import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ModelProvider,
  ProviderCredential,
  ProviderCredentialStatus,
  ProviderCredentialStorageMode,
  ProviderCredentialTestResponse,
} from '@agy/shared';
import {
  SAFE_SECRET_MANAGER_REF_REGEX,
  containsEnvInterpolation,
  isSafeHttpsIssuerUrl,
} from '@agy/shared';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Cloud,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  ApiError,
  createProviderCredential,
  deleteProviderCredential,
  getModelOnboardingReadiness,
  getProviderCredentials,
  rotateProviderCredential,
  testProviderCredential,
} from '../../api/client';
import { EmptyState, ErrorBanner, LoadingLedger } from '../PageState';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import {
  formatDateTime,
  formatLatency,
  formatProviderLabel,
  formatRelativeTime,
  formatShortDate,
} from '../../utils/format';

export interface ProviderCredentialsTabProps {
  /** Whether the active user can add, rotate, or delete credentials (Org Admin). */
  canManageCredentials?: boolean;
  /** Optional parent-managed credentials list; when omitted, fetched automatically. */
  credentials?: ProviderCredential[];
  /** Optional parent-supplied vault policy flag; auto-synced from GET /api/v1/model-credentials. */
  allowManagedVaultApiKeys?: boolean;
  /** Optional GCP project ID hint used in Secret Manager agy-ext-* examples. */
  gcpProjectId?: string | null;
  /** Optional Gateway service account email displayed on the built-in ADC row. */
  gatewayServiceAccountEmail?: string | null;
  /** Optional callback triggered after any create, rotate, delete, or persisted test. */
  onCredentialsChanged?: () => void | Promise<void>;
}

const EXTERNAL_PROVIDER_OPTIONS: ModelProvider[] = [
  'anthropic',
  'openai',
  'xai',
  'azure_openai',
  'deepseek',
  'mistral',
  'meta',
  'custom_openai',
  'google',
];

const PROVIDER_API_BASE_PLACEHOLDER: Record<ModelProvider, string> = {
  anthropic: 'https://api.anthropic.com (optional default)',
  openai: 'https://api.openai.com/v1 (optional default)',
  xai: 'https://api.x.ai/v1 (optional default)',
  azure_openai: 'https://<resource-name>.openai.azure.com (required)',
  deepseek: 'https://api.deepseek.com/v1 (optional default)',
  mistral: 'https://api.mistral.ai/v1 (optional default)',
  meta: 'https://api.llama.com/compat/v1 (optional default)',
  custom_openai: 'https://llm-gateway.example.com/v1 (required)',
  google: 'https://generativelanguage.googleapis.com (optional default)',
};

function dateInputToIsoEndOfDay(dateStr: string): string | null {
  const trimmed = dateStr.trim();
  if (!trimmed) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  return `${trimmed}T23:59:59Z`;
}

function isoToDateInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso.trim());
  return match ? match[1] : '';
}

function credentialStatusTag(status: ProviderCredentialStatus): {
  label: string;
  tone: 'healthy' | 'alert' | 'blocked' | 'neutral';
} {
  switch (status) {
    case 'verified':
      return { label: 'Verified', tone: 'healthy' };
    case 'unverified':
      return { label: 'Unverified', tone: 'alert' };
    case 'error':
      return { label: 'Error', tone: 'blocked' };
    case 'disabled':
      return { label: 'Disabled', tone: 'neutral' };
  }
}

function storageModeBadge(mode: ProviderCredentialStorageMode): {
  label: string;
  tone: 'healthy' | 'cobalt' | 'alert';
} {
  switch (mode) {
    case 'gcp_adc_keyless':
      return { label: 'Keyless ADC', tone: 'healthy' };
    case 'gcp_secret_manager':
      return { label: 'GCP Secret Manager', tone: 'cobalt' };
    case 'litellm_encrypted_vault':
      return { label: 'Encrypted Vault', tone: 'alert' };
  }
}

function validateSecretManagerRefClient(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'Enter a GCP Secret Manager reference (projects/<project>/secrets/agy-ext-<name>/versions/latest).';
  }
  if (containsEnvInterpolation(trimmed)) {
    return 'Environment variable interpolation (os.environ/ or ${...}) is not allowed.';
  }
  if (!SAFE_SECRET_MANAGER_REF_REGEX.test(trimmed)) {
    return 'Secret ref must match projects/<project>/secrets/agy-ext-<name>[/versions/<num|latest>].';
  }
  const secretMatch = /\/secrets\/([^/]+)/.exec(trimmed);
  if (!secretMatch || !secretMatch[1].startsWith('agy-ext-')) {
    return 'External secrets must use the agy-ext- prefix (platform secrets are blocked).';
  }
  return null;
}

function validateApiBaseClient(raw: string, provider: ModelProvider): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    if (provider === 'azure_openai' || provider === 'custom_openai') {
      return `An https:// API Base URL is required for ${formatProviderLabel(provider)}.`;
    }
    return null;
  }
  if (containsEnvInterpolation(trimmed)) {
    return 'API Base URL must not contain environment variable interpolation.';
  }
  if (!isSafeHttpsIssuerUrl(trimmed)) {
    return 'API Base URL must be a public https:// endpoint (localhost, RFC1918, and cloud metadata hosts are blocked).';
  }
  return null;
}

export function ProviderCredentialsTab({
  canManageCredentials = true,
  credentials: externalCredentials,
  allowManagedVaultApiKeys: externalAllowVault,
  gcpProjectId: gcpProjectIdProp = null,
  gatewayServiceAccountEmail = null,
  onCredentialsChanged,
}: ProviderCredentialsTabProps) {
  const { pushToast } = useToast();

  const [credentials, setCredentials] = useState<ProviderCredential[]>(externalCredentials ?? []);
  const [allowManagedVaultApiKeys, setAllowManagedVaultApiKeys] = useState<boolean>(
    externalAllowVault ?? false,
  );
  const [resolvedGcpProjectId, setResolvedGcpProjectId] = useState<string | null>(gcpProjectIdProp);
  const [loading, setLoading] = useState<boolean>(externalCredentials === undefined);
  const [error, setError] = useState<string | null>(null);

  // Built-in Vertex ADC live status probe state
  const [testingAdc, setTestingAdc] = useState(false);
  const [adcProbeResult, setAdcProbeResult] = useState<ProviderCredentialTestResponse | null>(null);

  // Row-level live test state (for GCP Secret Manager credentials)
  const [testingRowId, setTestingRowId] = useState<string | null>(null);

  // Add External Credential Drawer state
  const [addOpen, setAddOpen] = useState(false);
  const [addStorageMode, setAddStorageMode] =
    useState<ProviderCredentialStorageMode>('gcp_secret_manager');
  const [addProvider, setAddProvider] = useState<ModelProvider>('anthropic');
  const [addName, setAddName] = useState('');
  const [addSecretRef, setAddSecretRef] = useState('');
  const [addApiKey, setAddApiKey] = useState('');
  const [showAddApiKey, setShowAddApiKey] = useState(false);
  const [addApiBase, setAddApiBase] = useState('');
  const [addApiVersion, setAddApiVersion] = useState('2024-10-21');
  const [addExpiresDate, setAddExpiresDate] = useState('');
  const [addTesting, setAddTesting] = useState(false);
  const [addTestResult, setAddTestResult] = useState<ProviderCredentialTestResponse | null>(null);
  const [addTestStale, setAddTestStale] = useState(false);
  const [addSaving, setAddSaving] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  // Rotate Key Drawer state
  const [rotateTarget, setRotateTarget] = useState<ProviderCredential | null>(null);
  const [rotateSecretRef, setRotateSecretRef] = useState('');
  const [rotateApiKey, setRotateApiKey] = useState('');
  const [showRotateApiKey, setShowRotateApiKey] = useState(false);
  const [rotateExpiresDate, setRotateExpiresDate] = useState('');
  const [rotateReason, setRotateReason] = useState('');
  const [rotateTesting, setRotateTesting] = useState(false);
  const [rotateTestResult, setRotateTestResult] = useState<ProviderCredentialTestResponse | null>(
    null,
  );
  const [rotateTestedFingerprint, setRotateTestedFingerprint] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  const [rotateError, setRotateError] = useState<string | null>(null);

  // Inline Delete Confirmation state
  const [deleteTarget, setDeleteTarget] = useState<ProviderCredential | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Sync optional controlled props when parent updates them
  useEffect(() => {
    if (externalCredentials !== undefined) {
      setCredentials(externalCredentials);
    }
  }, [externalCredentials]);

  useEffect(() => {
    if (externalAllowVault !== undefined) {
      setAllowManagedVaultApiKeys(externalAllowVault);
    }
  }, [externalAllowVault]);

  useEffect(() => {
    if (gcpProjectIdProp !== null) {
      setResolvedGcpProjectId(gcpProjectIdProp);
    }
  }, [gcpProjectIdProp]);

  const loadCredentials = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const res = await getProviderCredentials();
      setCredentials(res.credentials);
      setAllowManagedVaultApiKeys(res.allowManagedVaultApiKeys);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load provider credentials');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCredentials(externalCredentials !== undefined);
  }, [loadCredentials, externalCredentials]);

  // Resolve default GCP project ID from readiness endpoint if not provided by parent
  useEffect(() => {
    if (gcpProjectIdProp) return;
    let active = true;
    void getModelOnboardingReadiness()
      .then((res) => {
        if (!active) return;
        if (res.defaultGcpProjectId) {
          setResolvedGcpProjectId(res.defaultGcpProjectId);
        }
        setAllowManagedVaultApiKeys(res.allowManagedVaultApiKeys);
      })
      .catch(() => {
        // Non-blocking hint lookup
      });
    return () => {
      active = false;
    };
  }, [gcpProjectIdProp]);

  const externalOnlyCredentials = useMemo(
    () => credentials.filter((c) => c.storageMode !== 'gcp_adc_keyless'),
    [credentials],
  );

  const rotateCandidateFingerprint = useMemo(
    () =>
      JSON.stringify({
        credentialId: rotateTarget?.credentialId ?? '',
        secretRef: rotateSecretRef.trim(),
        keyLen: rotateApiKey.trim().length,
        keyPrefix: rotateApiKey.trim().slice(0, 4),
        keySuffix: rotateApiKey.trim().slice(-4),
      }),
    [rotateTarget?.credentialId, rotateSecretRef, rotateApiKey],
  );

  const isRotateTestFreshPass = Boolean(
    rotateTestResult?.ok && rotateTestedFingerprint === rotateCandidateFingerprint,
  );

  function openAddDrawer() {
    if (!canManageCredentials) return;
    setAddStorageMode('gcp_secret_manager');
    setAddProvider('anthropic');
    setAddName('');
    setAddSecretRef(
      resolvedGcpProjectId
        ? `projects/${resolvedGcpProjectId}/secrets/agy-ext-anthropic-prod/versions/latest`
        : '',
    );
    setAddApiKey('');
    setShowAddApiKey(false);
    setAddApiBase('');
    setAddApiVersion('2024-10-21');
    setAddExpiresDate('');
    setAddTestResult(null);
    setAddTestStale(false);
    setAddError(null);
    setAddOpen(true);
  }

  function closeAddDrawer() {
    if (addSaving) return;
    // Clear write-only secret material immediately from component memory
    setAddApiKey('');
    setShowAddApiKey(false);
    setAddOpen(false);
  }

  function markAddTestStale() {
    if (addTestResult) setAddTestStale(true);
  }

  function validateAddForm(): string | null {
    if (addName.trim().length < 2) {
      return 'Enter a Display Name (at least 2 characters).';
    }
    const baseErr = validateApiBaseClient(addApiBase, addProvider);
    if (baseErr) return baseErr;

    if (addStorageMode === 'gcp_secret_manager') {
      const refErr = validateSecretManagerRefClient(addSecretRef);
      if (refErr) return refErr;
    } else if (addStorageMode === 'litellm_encrypted_vault') {
      if (!allowManagedVaultApiKeys) {
        return 'Managed Encrypted Vault API keys are disabled by enterprise policy (allowManagedVaultApiKeys=false).';
      }
      const trimmedKey = addApiKey.trim();
      if (trimmedKey.length < 4) {
        return 'Enter a valid external provider API key (minimum 4 characters).';
      }
      if (containsEnvInterpolation(trimmedKey)) {
        return 'API key must not contain environment variable interpolation (os.environ/ or ${...}).';
      }
    }
    return null;
  }

  async function handleTestAddCredential() {
    setAddError(null);
    const baseErr = validateApiBaseClient(addApiBase, addProvider);
    if (baseErr) {
      setAddError(baseErr);
      return;
    }
    if (addStorageMode === 'gcp_secret_manager') {
      const refErr = validateSecretManagerRefClient(addSecretRef);
      if (refErr) {
        setAddError(refErr);
        return;
      }
    } else if (addStorageMode === 'litellm_encrypted_vault') {
      if (!allowManagedVaultApiKeys) {
        setAddError(
          'Managed Encrypted Vault API keys are disabled by enterprise policy. Use GCP Secret Manager (agy-ext-*).',
        );
        return;
      }
      if (addApiKey.trim().length < 4) {
        setAddError('Enter an API key before running a live connectivity test.');
        return;
      }
    }

    setAddTesting(true);
    setAddTestStale(false);
    try {
      const res = await testProviderCredential({
        provider: addProvider,
        storageMode: addStorageMode,
        ...(addStorageMode === 'gcp_secret_manager'
          ? { secretManagerRef: addSecretRef.trim() }
          : { apiKey: addApiKey.trim() }),
        ...(addApiBase.trim() ? { apiBase: addApiBase.trim() } : {}),
        ...(addProvider === 'azure_openai' && addApiVersion.trim()
          ? { apiVersion: addApiVersion.trim() }
          : {}),
        persistStatus: false,
      });
      setAddTestResult(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Credential connectivity test failed';
      setAddError(msg);
      setAddTestResult(null);
    } finally {
      setAddTesting(false);
    }
  }

  async function handleSaveCredential(e: React.FormEvent) {
    e.preventDefault();
    setAddError(null);
    const validationErr = validateAddForm();
    if (validationErr) {
      setAddError(validationErr);
      return;
    }

    setAddSaving(true);
    try {
      const created = await createProviderCredential({
        name: addName.trim(),
        provider: addProvider,
        storageMode: addStorageMode,
        ...(addStorageMode === 'gcp_secret_manager'
          ? { secretManagerRef: addSecretRef.trim() }
          : { apiKey: addApiKey.trim() }),
        apiBase: addApiBase.trim() || null,
        apiVersion:
          addProvider === 'azure_openai' && addApiVersion.trim() ? addApiVersion.trim() : null,
        expiresAt: dateInputToIsoEndOfDay(addExpiresDate),
        ...(addTestResult?.ok && !addTestStale ? { verifyLive: true } : {}),
      });
      setAddApiKey('');
      setShowAddApiKey(false);
      setAddOpen(false);
      pushToast({
        variant: 'success',
        title: `Added credential "${created.name}"`,
        description:
          created.storageMode === 'gcp_secret_manager'
            ? 'Registered GCP Secret Manager reference (zero plaintext stored in Control Plane).'
            : 'Encrypted credential metadata saved; raw API key never stored in Control Plane DB.',
      });
      await loadCredentials(true);
      await onCredentialsChanged?.();
    } catch (err) {
      setAddError(err instanceof Error ? err.message : 'Failed to save provider credential');
    } finally {
      setAddSaving(false);
    }
  }

  async function handleTestAdcKeyless() {
    setTestingAdc(true);
    try {
      const res = await testProviderCredential({
        provider: 'google',
        storageMode: 'gcp_adc_keyless',
        persistStatus: false,
      });
      setAdcProbeResult(res);
      pushToast({
        variant: res.ok ? 'success' : 'warning',
        title: res.ok ? 'GCP Vertex AI ADC Verified' : 'Vertex AI ADC Advisory',
        description: res.message,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'ADC probe failed',
        description: err instanceof Error ? err.message : 'Unable to probe Vertex AI ADC',
      });
    } finally {
      setTestingAdc(false);
    }
  }

  async function handleTestExistingCredential(cred: ProviderCredential) {
    setTestingRowId(cred.credentialId);
    try {
      const res = await testProviderCredential({
        credentialId: cred.credentialId,
        provider: cred.provider,
        storageMode: cred.storageMode,
        persistStatus: true,
      });
      pushToast({
        variant: res.ok ? 'success' : 'warning',
        title: res.ok
          ? `Verified "${cred.name}" (${formatLatency(res.latencyMs)})`
          : `Verification failed for "${cred.name}"`,
        description: res.message,
      });
      await loadCredentials(true);
      await onCredentialsChanged?.();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Credential test failed',
        description: err instanceof Error ? err.message : 'Unable to test credential',
      });
    } finally {
      setTestingRowId(null);
    }
  }

  function openRotateDrawer(cred: ProviderCredential) {
    if (!canManageCredentials) return;
    setRotateTarget(cred);
    setRotateSecretRef(cred.secretManagerRef ?? '');
    setRotateApiKey('');
    setShowRotateApiKey(false);
    setRotateExpiresDate(isoToDateInput(cred.expiresAt));
    setRotateReason('');
    setRotateTestResult(null);
    setRotateTestedFingerprint(null);
    setRotateError(null);
  }

  function closeRotateDrawer() {
    if (rotating) return;
    setRotateApiKey('');
    setShowRotateApiKey(false);
    setRotateTarget(null);
  }

  async function runRotateLiveTest(target: ProviderCredential): Promise<boolean> {
    setRotateError(null);
    if (target.storageMode === 'gcp_secret_manager') {
      const refErr = validateSecretManagerRefClient(rotateSecretRef);
      if (refErr) {
        setRotateError(refErr);
        return false;
      }
    } else if (target.storageMode === 'litellm_encrypted_vault') {
      if (!allowManagedVaultApiKeys) {
        setRotateError(
          'Managed Encrypted Vault keys are disabled by enterprise policy (allowManagedVaultApiKeys=false).',
        );
        return false;
      }
      if (rotateApiKey.trim().length < 4) {
        setRotateError('Enter the replacement API key (minimum 4 characters) before testing.');
        return false;
      }
      if (containsEnvInterpolation(rotateApiKey)) {
        setRotateError('Replacement API key must not contain environment variable interpolation.');
        return false;
      }
    }

    const fpAtStart = rotateCandidateFingerprint;
    setRotateTesting(true);
    try {
      const res = await testProviderCredential({
        provider: target.provider,
        storageMode: target.storageMode,
        ...(target.storageMode === 'gcp_secret_manager'
          ? { secretManagerRef: rotateSecretRef.trim() }
          : { apiKey: rotateApiKey.trim() }),
        ...(target.apiBase ? { apiBase: target.apiBase } : {}),
        ...(target.apiVersion ? { apiVersion: target.apiVersion } : {}),
        persistStatus: false,
      });
      setRotateTestResult(res);
      setRotateTestedFingerprint(fpAtStart);
      if (!res.ok) {
        setRotateError(res.message);
      }
      return res.ok;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Live verification of replacement key failed';
      setRotateError(msg);
      setRotateTestResult(null);
      setRotateTestedFingerprint(null);
      return false;
    } finally {
      setRotateTesting(false);
    }
  }

  async function handleConfirmRotate(e: React.FormEvent) {
    e.preventDefault();
    if (!rotateTarget) return;
    setRotateError(null);

    // Strictly verify live FIRST before rotating any bound LiteLLM models
    if (!isRotateTestFreshPass) {
      const passed = await runRotateLiveTest(rotateTarget);
      if (!passed) return;
    }

    setRotating(true);
    try {
      const updated = await rotateProviderCredential(rotateTarget.credentialId, {
        ...(rotateTarget.storageMode === 'gcp_secret_manager'
          ? { secretManagerRef: rotateSecretRef.trim() }
          : { apiKey: rotateApiKey.trim() }),
        expiresAt: dateInputToIsoEndOfDay(rotateExpiresDate),
        ...(rotateReason.trim().length >= 2 ? { reason: rotateReason.trim() } : {}),
      });
      const boundCount = rotateTarget.boundModelCount ?? updated.boundModelCount ?? 0;
      setRotateApiKey('');
      setShowRotateApiKey(false);
      setRotateTarget(null);
      pushToast({
        variant: 'success',
        title: `Rotated "${updated.name}"`,
        description:
          boundCount > 0
            ? `Verified live and atomically updated ${boundCount} bound LiteLLM model route${boundCount === 1 ? '' : 's'}.`
            : 'Verified live and updated credential version in the vault.',
      });
      await loadCredentials(true);
      await onCredentialsChanged?.();
    } catch (err) {
      setRotateError(err instanceof Error ? err.message : 'Failed to rotate credential');
    } finally {
      setRotating(false);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || !canManageCredentials) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteProviderCredential(deleteTarget.credentialId);
      pushToast({
        variant: 'info',
        title: `Deleted credential "${deleteTarget.name}"`,
        description: 'Removed external provider credential metadata from the vault.',
      });
      setDeleteTarget(null);
      await loadCredentials(true);
      await onCredentialsChanged?.();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CREDENTIAL_IN_USE') {
        setDeleteError(err.message);
      } else {
        setDeleteError(err instanceof Error ? err.message : 'Unable to delete provider credential');
      }
    } finally {
      setDeleting(false);
    }
  }

  if (loading && credentials.length === 0) {
    return <LoadingLedger rows={4} />;
  }
  if (error && credentials.length === 0) {
    return <ErrorBanner message={error} onRetry={() => void loadCredentials(false)} />;
  }

  const verifiedExternalCount = externalOnlyCredentials.filter(
    (c) => c.status === 'verified',
  ).length;
  const secretManagerCount = externalOnlyCredentials.filter(
    (c) => c.storageMode === 'gcp_secret_manager',
  ).length;

  return (
    <div className="space-y-5" data-testid="provider-credentials-tab">
      {/* Executive Vault Summary Strip */}
      <section
        aria-label="Provider credential vault summary"
        className="ledger-surface grid grid-cols-1 divide-y divide-line md:grid-cols-3 md:divide-x md:divide-y-0"
      >
        <div className="flex flex-col justify-between p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-[0.06em] text-muted uppercase">
              Primary In-Perimeter Auth
            </span>
            <StatusTag label="IN-PERIMETER GCP" tone="healthy" mono />
          </div>
          <div className="mt-2 flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 shrink-0 text-positive" strokeWidth={1.75} />
            <span className="text-sm font-semibold text-ink">GCP Vertex AI ADC (Keyless)</span>
          </div>
          <p className="mt-1.5 text-[11.5px] text-muted">
            Zero static API keys for 1P Gemini 4, Vertex Model Garden MaaS &amp; Dedicated Endpoints
          </p>
        </div>

        <div className="flex flex-col justify-between p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-[0.06em] text-muted uppercase">
              External Vault Credentials
            </span>
            <StatusTag
              label={`${verifiedExternalCount}/${externalOnlyCredentials.length} VERIFIED`}
              tone={
                externalOnlyCredentials.length === 0
                  ? 'neutral'
                  : verifiedExternalCount === externalOnlyCredentials.length
                    ? 'healthy'
                    : 'alert'
              }
              mono
            />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="font-mono-tabular text-2xl font-semibold tracking-tight text-ink">
              {externalOnlyCredentials.length}
            </span>
            <span className="font-mono-tabular text-xs text-muted">
              configured · {secretManagerCount} Secret Manager
            </span>
          </div>
          <p className="mt-1.5 text-[11.5px] text-muted">
            Raw keys are never stored in Control Plane PostgreSQL or returned by any GET API
          </p>
        </div>

        <div className="flex flex-col justify-between p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-[0.06em] text-muted uppercase">
              Vault Policy Mode
            </span>
            <StatusTag
              label={allowManagedVaultApiKeys ? 'SM + VAULT' : 'SECRET MANAGER ONLY'}
              tone={allowManagedVaultApiKeys ? 'cobalt' : 'healthy'}
              mono
            />
          </div>
          <div className="mt-2 flex items-center gap-2">
            <Lock className="h-4 w-4 shrink-0 text-plot" strokeWidth={1.75} />
            <span className="text-sm font-semibold text-ink">
              {allowManagedVaultApiKeys
                ? 'Secret Manager & Encrypted Vault'
                : 'Strict GCP Secret Manager Only'}
            </span>
          </div>
          <p className="mt-1.5 text-[11.5px] text-muted">
            {allowManagedVaultApiKeys
              ? 'Supports agy-ext-* Secret Manager refs and LITELLM_SALT_KEY encrypted keys'
              : 'Direct API key upload disabled (allowManagedVaultApiKeys=false); use agy-ext-* secrets'}
          </p>
        </div>
      </section>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-ink">Provider Credential Vault</h2>
          <p className="mt-0.5 text-xs text-mid">
            Manage keyless Vertex AI ADC and external provider credentials with live test-before-rotate.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {!canManageCredentials ? (
            <StatusTag label="Read-only · Org Admin required" tone="neutral" />
          ) : null}
          <button
            type="button"
            data-testid="credentials-refresh-btn"
            onClick={() => void loadCredentials(true)}
            className="ledger-btn-secondary"
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} />
            Refresh
          </button>
          {canManageCredentials ? (
            <button
              type="button"
              id="btn-add-external-credential"
              data-testid="btn-add-external-credential"
              onClick={openAddDrawer}
              className="ledger-btn-primary"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
              Add External Credential
            </button>
          ) : null}
        </div>
      </div>

      {/* Inline Delete Confirmation / CREDENTIAL_IN_USE Guard Banner */}
      {deleteTarget ? (
        <section
          role="alertdialog"
          aria-label="Confirm provider credential deletion"
          data-testid="delete-credential-confirm-banner"
          className={`ledger-surface flex flex-wrap items-center justify-between gap-4 p-4 ${
            (deleteTarget.boundModelCount ?? 0) > 0
              ? 'border-status-alert-border bg-status-alert-bg/55'
              : 'border-status-blocked-border bg-status-blocked-bg/55'
          }`}
        >
          <div className="flex items-start gap-3">
            <AlertTriangle
              className={`mt-0.5 h-4 w-4 shrink-0 ${
                (deleteTarget.boundModelCount ?? 0) > 0
                  ? 'text-status-alert'
                  : 'text-status-blocked'
              }`}
              strokeWidth={1.75}
            />
            <div className="space-y-1 text-xs">
              {(deleteTarget.boundModelCount ?? 0) > 0 ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="font-semibold text-status-alert">
                      Cannot delete &ldquo;{deleteTarget.name}&rdquo; — credential is in active use
                    </p>
                    <StatusTag label="CREDENTIAL_IN_USE" tone="alert" mono />
                  </div>
                  <p className="text-mid">
                    <strong className="font-mono-tabular text-ink">
                      {deleteTarget.boundModelCount}
                    </strong>{' '}
                    model{deleteTarget.boundModelCount === 1 ? '' : 's'} currently reference this
                    credential. Reassign or remove those model routes before deleting this
                    credential.
                  </p>
                </>
              ) : (
                <>
                  <p className="font-semibold text-status-blocked">
                    Delete credential &ldquo;{deleteTarget.name}&rdquo; (
                    {formatProviderLabel(deleteTarget.provider)})?
                  </p>
                  <p className="text-mid">
                    Removes this credential from the Control Plane vault. Underlying GCP Secret
                    Manager secrets are untouched and remain managed in Google Cloud.
                  </p>
                </>
              )}
              {deleteError ? (
                <p
                  data-testid="delete-credential-error"
                  className="font-medium text-status-blocked"
                >
                  {deleteError}
                </p>
              ) : null}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={deleting}
              onClick={() => {
                setDeleteTarget(null);
                setDeleteError(null);
              }}
              className="ledger-btn-secondary text-xs"
            >
              {(deleteTarget.boundModelCount ?? 0) > 0 ? 'Dismiss' : 'Cancel'}
            </button>
            {(deleteTarget.boundModelCount ?? 0) === 0 ? (
              <button
                type="button"
                data-testid="btn-confirm-delete-credential"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
                className="ledger-btn-danger text-xs"
              >
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                {deleting ? 'Deleting…' : 'Confirm Delete'}
              </button>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* Credential Ledger Table */}
      <section className="ledger-surface overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px] border-collapse text-left text-xs">
            <thead>
              <tr>
                <th className="ledger-th">Credential</th>
                <th className="ledger-th">Provider</th>
                <th className="ledger-th">Storage Mode</th>
                <th className="ledger-th">Fingerprint / Secret Ref</th>
                <th className="ledger-th text-center">Bound Models</th>
                <th className="ledger-th">Status</th>
                <th className="ledger-th">Last Tested / Rotated</th>
                <th className="ledger-th text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {/* Built-in Non-Deletable GCP Vertex AI ADC (Keyless) Row */}
              <tr
                data-testid="credential-row-gcp-adc-keyless"
                className="bg-positive-soft/20 transition-colors hover:bg-positive-soft/35"
              >
                <td className="px-3.5 py-3">
                  <div className="flex items-center gap-2.5">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-status-healthy-border bg-positive-soft text-positive">
                      <Cloud className="h-3.5 w-3.5" strokeWidth={1.75} />
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="font-semibold text-ink">GCP Vertex AI ADC (Keyless)</p>
                        <StatusTag label="IN-PERIMETER GCP" tone="healthy" mono />
                      </div>
                      <p className="truncate font-mono-tabular text-[11px] text-muted">
                        {gatewayServiceAccountEmail
                          ? `Gateway SA: ${gatewayServiceAccountEmail}`
                          : resolvedGcpProjectId
                            ? `Active Gateway Service Account · project ${resolvedGcpProjectId}`
                            : 'Active Cloud Run Gateway Service Account (OAuth2 ADC)'}
                      </p>
                    </div>
                  </div>
                </td>
                <td className="px-3.5 py-3 whitespace-nowrap text-mid">
                  Google Cloud Vertex AI
                </td>
                <td className="px-3.5 py-3 whitespace-nowrap">
                  <StatusTag label="Keyless ADC" tone="healthy" />
                </td>
                <td className="px-3.5 py-3 font-mono-tabular text-[11px] text-mid">
                  Workload Identity / ADC (No API Key)
                </td>
                <td className="px-3.5 py-3 text-center whitespace-nowrap">
                  <StatusTag label="All Vertex" tone="neutral" mono />
                </td>
                <td className="px-3.5 py-3 whitespace-nowrap">
                  <StatusTag
                    label={adcProbeResult && !adcProbeResult.ok ? 'Advisory' : 'Verified'}
                    tone={adcProbeResult && !adcProbeResult.ok ? 'alert' : 'healthy'}
                  />
                </td>
                <td className="px-3.5 py-3 text-[11px] text-mid whitespace-nowrap">
                  {adcProbeResult ? (
                    <span className="font-mono-tabular">
                      Probed ({formatLatency(adcProbeResult.latencyMs)})
                    </span>
                  ) : (
                    <span>Auto-rotated OAuth2</span>
                  )}
                </td>
                <td className="px-3.5 py-3 text-right whitespace-nowrap">
                  <div className="inline-flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      data-testid="btn-test-adc-keyless"
                      disabled={testingAdc}
                      onClick={() => void handleTestAdcKeyless()}
                      className="ledger-btn-secondary h-7 px-2.5 py-0 text-[11.5px] text-plot"
                    >
                      <Play className="h-3 w-3" strokeWidth={1.75} />
                      {testingAdc ? 'Testing…' : 'Test ADC'}
                    </button>
                    <span
                      title="Built-in keyless Google Cloud ADC cannot be deleted"
                      className="inline-flex items-center gap-1 rounded-md border border-line bg-paper px-2 py-1 text-[11px] font-medium text-muted"
                    >
                      <Lock className="h-3 w-3" strokeWidth={1.75} />
                      Built-in
                    </span>
                  </div>
                </td>
              </tr>

              {/* Configured External Provider Credentials */}
              {externalOnlyCredentials.map((cred) => {
                const statusBadge = credentialStatusTag(cred.status);
                const modeBadge = storageModeBadge(cred.storageMode);
                const boundCount = cred.boundModelCount ?? 0;
                const isSecretManager = cred.storageMode === 'gcp_secret_manager';
                const fingerprintOrRef = cred.secretManagerRef || cred.maskedKeyPreview || '—';

                return (
                  <tr
                    key={cred.credentialId}
                    data-testid={`credential-row-${cred.credentialId}`}
                    className="transition-colors hover:bg-surface-hover"
                  >
                    <td className="px-3.5 py-3">
                      <div className="flex items-center gap-2.5">
                        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-line bg-paper text-plot">
                          <KeyRound className="h-3.5 w-3.5" strokeWidth={1.75} />
                        </span>
                        <div className="min-w-0">
                          <p className="font-semibold text-ink">{cred.name}</p>
                          <p className="truncate font-mono-tabular text-[11px] text-muted">
                            {cred.apiBase ? cred.apiBase : cred.credentialId}
                            {cred.apiVersion ? ` · v=${cred.apiVersion}` : ''}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td className="px-3.5 py-3 whitespace-nowrap text-ink">
                      {formatProviderLabel(cred.provider)}
                    </td>
                    <td className="px-3.5 py-3 whitespace-nowrap">
                      <StatusTag label={modeBadge.label} tone={modeBadge.tone} />
                    </td>
                    <td className="px-3.5 py-3">
                      <span
                        title={fingerprintOrRef}
                        className="block max-w-[260px] truncate font-mono-tabular text-[11.5px] text-ink"
                      >
                        {fingerprintOrRef}
                      </span>
                    </td>
                    <td className="px-3.5 py-3 text-center whitespace-nowrap">
                      <span
                        className={`inline-flex min-w-[26px] items-center justify-center rounded-md border px-1.5 py-0.5 font-mono-tabular text-[11px] font-semibold ${
                          boundCount > 0
                            ? 'border-accent-border bg-accent-subtle text-blue-5'
                            : 'border-line bg-paper text-muted'
                        }`}
                      >
                        {boundCount}
                      </span>
                    </td>
                    <td className="px-3.5 py-3 whitespace-nowrap">
                      <span title={cred.lastTestMessage ?? undefined}>
                        <StatusTag label={statusBadge.label} tone={statusBadge.tone} />
                      </span>
                    </td>
                    <td className="px-3.5 py-3 whitespace-nowrap text-[11px]">
                      <div className="space-y-0.5">
                        <p className="text-mid" title={formatDateTime(cred.lastTestedAt)}>
                          Tested:{' '}
                          <span className="font-mono-tabular text-ink">
                            {formatRelativeTime(cred.lastTestedAt)}
                          </span>
                        </p>
                        <p className="text-muted" title={formatDateTime(cred.rotatedAt)}>
                          Rotated:{' '}
                          <span className="font-mono-tabular">
                            {cred.rotatedAt ? formatRelativeTime(cred.rotatedAt) : 'Initial'}
                          </span>
                          {cred.expiresAt ? (
                            <span className="ml-1.5 text-status-alert">
                              · Exp {formatShortDate(cred.expiresAt)}
                            </span>
                          ) : null}
                        </p>
                      </div>
                    </td>
                    <td className="px-3.5 py-3 text-right whitespace-nowrap">
                      {canManageCredentials ? (
                        <div className="inline-flex items-center justify-end gap-1.5">
                          {isSecretManager ? (
                            <button
                              type="button"
                              data-testid={`test-credential-${cred.credentialId}`}
                              disabled={testingRowId === cred.credentialId}
                              onClick={() => void handleTestExistingCredential(cred)}
                              className="ledger-btn-secondary h-7 px-2.5 py-0 text-[11.5px] text-plot"
                            >
                              <Play className="h-3 w-3" strokeWidth={1.75} />
                              {testingRowId === cred.credentialId ? 'Testing…' : 'Test'}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            data-testid={`rotate-credential-${cred.credentialId}`}
                            onClick={() => openRotateDrawer(cred)}
                            className="ledger-btn-secondary h-7 px-2.5 py-0 text-[11.5px]"
                          >
                            <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
                            Rotate Key
                          </button>
                          <button
                            type="button"
                            data-testid={`delete-credential-${cred.credentialId}`}
                            aria-label={`Delete ${cred.name}`}
                            title={
                              boundCount > 0
                                ? `In use by ${boundCount} model(s)`
                                : `Delete ${cred.name}`
                            }
                            onClick={() => {
                              setDeleteError(null);
                              setDeleteTarget(cred);
                            }}
                            className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-line bg-card text-muted transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                          >
                            <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                          </button>
                        </div>
                      ) : (
                        <span className="text-[11px] text-muted">View only</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {externalOnlyCredentials.length === 0 ? (
          <div className="border-t border-line bg-paper/50">
            <EmptyState
              title="No external provider API keys registered"
              description="All Vertex AI Model Garden & Dedicated Endpoint models run keyless via GCP ADC above. Add an external credential only when onboarding direct third-party vendor endpoints."
              action={
                canManageCredentials ? (
                  <button
                    type="button"
                    onClick={openAddDrawer}
                    className="ledger-btn-secondary text-xs"
                  >
                    <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                    Add External Credential
                  </button>
                ) : undefined
              }
            />
          </div>
        ) : null}
      </section>

      {/* ================================================================= */}
      {/* ADD EXTERNAL CREDENTIAL SLIDE-OVER DRAWER                         */}
      {/* ================================================================= */}
      <SlideOverDrawer
        open={addOpen}
        onClose={closeAddDrawer}
        title="Add External Provider Credential"
        subtitle="Test live connectivity before registering. Plaintext API keys are never persisted in Control Plane DB."
        widthClass="max-w-xl"
        testId="add-credential-drawer"
        footer={
          <>
            <button
              type="button"
              disabled={addSaving}
              onClick={closeAddDrawer}
              className="ledger-btn-secondary"
            >
              Cancel
            </button>
            <button
              type="button"
              data-testid="btn-test-add-credential"
              disabled={addTesting || addSaving}
              onClick={() => void handleTestAddCredential()}
              className="ledger-btn-secondary text-plot"
            >
              <Play className="h-3.5 w-3.5" strokeWidth={1.75} />
              {addTesting ? 'Testing Live…' : 'Test Connection Live'}
            </button>
            <button
              type="submit"
              form="add-credential-form"
              data-testid="btn-save-credential"
              disabled={addSaving || addTesting}
              className="ledger-btn-primary"
            >
              <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.75} />
              {addSaving ? 'Saving…' : 'Save Credential'}
            </button>
          </>
        }
      >
        <form id="add-credential-form" onSubmit={handleSaveCredential} className="space-y-5">
          {addError ? (
            <div
              role="alert"
              data-testid="add-credential-error"
              className="flex items-start gap-2.5 rounded-lg border border-status-blocked-border bg-status-blocked-bg/65 px-3.5 py-2.5 text-xs text-status-blocked"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
              <span className="leading-relaxed">{addError}</span>
            </div>
          ) : null}

          {/* Storage Mode Selection */}
          <div className="space-y-2">
            <span className="ledger-label">Credential Storage Mode</span>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2" role="radiogroup">
              <button
                type="button"
                data-testid="storage-mode-gcp_secret_manager"
                onClick={() => {
                  setAddStorageMode('gcp_secret_manager');
                  setAddApiKey('');
                  setAddError(null);
                  markAddTestStale();
                }}
                className={`flex flex-col justify-between rounded-xl border p-3.5 text-left transition-colors ${
                  addStorageMode === 'gcp_secret_manager'
                    ? 'border-plot bg-accent-subtle/55 ring-1 ring-plot/25'
                    : 'border-line bg-card hover:bg-surface-hover'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-ink">GCP Secret Manager</span>
                  <StatusTag label="RECOMMENDED" tone="healthy" mono />
                </div>
                <p className="mt-1.5 text-[11px] leading-relaxed text-mid">
                  Reference an <code className="font-mono-tabular">agy-ext-*</code> secret in GCP
                  Secret Manager. Gateway resolves via ADC at request time.
                </p>
              </button>

              <button
                type="button"
                data-testid="storage-mode-litellm_encrypted_vault"
                disabled={!allowManagedVaultApiKeys}
                aria-disabled={!allowManagedVaultApiKeys}
                onClick={() => {
                  if (!allowManagedVaultApiKeys) return;
                  setAddStorageMode('litellm_encrypted_vault');
                  setAddError(null);
                  markAddTestStale();
                }}
                className={`flex flex-col justify-between rounded-xl border p-3.5 text-left transition-colors ${
                  !allowManagedVaultApiKeys
                    ? 'cursor-not-allowed border-line bg-paper opacity-60'
                    : addStorageMode === 'litellm_encrypted_vault'
                      ? 'border-plot bg-accent-subtle/55 ring-1 ring-plot/25'
                      : 'border-line bg-card hover:bg-surface-hover'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-ink">Managed Encrypted Vault</span>
                  <StatusTag
                    label={allowManagedVaultApiKeys ? 'SALT KEY' : 'DISABLED BY POLICY'}
                    tone={allowManagedVaultApiKeys ? 'alert' : 'neutral'}
                    mono
                  />
                </div>
                <p className="mt-1.5 text-[11px] leading-relaxed text-mid">
                  {allowManagedVaultApiKeys
                    ? 'Write-only API key encrypted by LiteLLM (LITELLM_SALT_KEY); only masked preview stored.'
                    : 'Disabled by allowManagedVaultApiKeys=false policy. Enable in Ops Settings or use Secret Manager.'}
                </p>
              </button>
            </div>
          </div>

          {/* Provider & Display Name */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="cred-provider" className="ledger-label">
                External Provider
              </label>
              <select
                id="cred-provider"
                data-testid="cred-provider-select"
                value={addProvider}
                onChange={(e) => {
                  const next = e.target.value as ModelProvider;
                  setAddProvider(next);
                  setAddError(null);
                  markAddTestStale();
                }}
                className="ledger-input"
              >
                {EXTERNAL_PROVIDER_OPTIONS.map((p) => (
                  <option key={p} value={p}>
                    {formatProviderLabel(p)}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="cred-display-name" className="ledger-label">
                Display Name
              </label>
              <input
                id="cred-display-name"
                data-testid="cred-display-name-input"
                type="text"
                required
                minLength={2}
                maxLength={120}
                placeholder="e.g. Anthropic Production Key"
                value={addName}
                onChange={(e) => setAddName(e.target.value)}
                className="ledger-input"
              />
            </div>
          </div>

          {/* Secret Material Input (strictly matched to storage mode) */}
          {addStorageMode === 'gcp_secret_manager' ? (
            <div className="rounded-xl border border-line bg-paper p-4 space-y-2">
              <label htmlFor="cred-secret-ref" className="ledger-label">
                GCP Secret Manager Reference (<code className="font-mono-tabular">agy-ext-*</code>)
              </label>
              <input
                id="cred-secret-ref"
                data-testid="cred-secret-ref-input"
                type="text"
                required
                placeholder={`projects/${resolvedGcpProjectId || 'my-gcp-project'}/secrets/agy-ext-${addProvider}-prod/versions/latest`}
                value={addSecretRef}
                onChange={(e) => {
                  setAddSecretRef(e.target.value);
                  markAddTestStale();
                }}
                className="ledger-input font-mono-tabular text-xs"
              />
              <p className="ledger-hint">
                Must start with <code className="font-mono-tabular">agy-ext-</code> inside the
                deployment GCP project. Grant{' '}
                <code className="font-mono-tabular">roles/secretmanager.secretAccessor</code> to the
                Gateway SA.
              </p>
            </div>
          ) : (
            <div className="rounded-xl border border-line bg-paper p-4 space-y-2">
              <label htmlFor="cred-api-key" className="ledger-label">
                External Provider API Key (Write-Only)
              </label>
              <div className="relative">
                <input
                  id="cred-api-key"
                  data-testid="cred-api-key-input"
                  type={showAddApiKey ? 'text' : 'password'}
                  required
                  autoComplete="new-password"
                  spellCheck={false}
                  placeholder="sk-..."
                  value={addApiKey}
                  onChange={(e) => {
                    setAddApiKey(e.target.value);
                    markAddTestStale();
                  }}
                  className="ledger-input pr-10 font-mono-tabular text-xs"
                />
                <button
                  type="button"
                  aria-label={showAddApiKey ? 'Hide API key' : 'Show API key'}
                  onClick={() => setShowAddApiKey((prev) => !prev)}
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-muted hover:text-ink"
                >
                  {showAddApiKey ? (
                    <EyeOff className="h-3.5 w-3.5" strokeWidth={1.75} />
                  ) : (
                    <Eye className="h-3.5 w-3.5" strokeWidth={1.75} />
                  )}
                </button>
              </div>
              <p className="ledger-hint">
                Write-only secret: encrypted via LiteLLM vault and masked immediately (e.g.{' '}
                <code className="font-mono-tabular">sk-...9f2A</code>). Never returned in GET APIs.
              </p>
            </div>
          )}

          {/* Optional API Base, Azure API Version, and Expiry Date */}
          <div className="space-y-4 rounded-xl border border-line bg-paper p-4">
            <div>
              <label htmlFor="cred-api-base" className="ledger-label">
                API Base URL{' '}
                {addProvider === 'azure_openai' || addProvider === 'custom_openai'
                  ? '(Required)'
                  : '(Optional Override)'}
              </label>
              <input
                id="cred-api-base"
                data-testid="cred-api-base-input"
                type="url"
                required={addProvider === 'azure_openai' || addProvider === 'custom_openai'}
                placeholder={PROVIDER_API_BASE_PLACEHOLDER[addProvider]}
                value={addApiBase}
                onChange={(e) => {
                  setAddApiBase(e.target.value);
                  markAddTestStale();
                }}
                className="ledger-input font-mono-tabular text-xs"
              />
              <p className="ledger-hint">
                SSRF Guard: public <code className="font-mono-tabular">https://</code> hosts only.
                Localhost, RFC1918 private networks, and cloud metadata IPs are strictly blocked.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {addProvider === 'azure_openai' ? (
                <div>
                  <label htmlFor="cred-api-version" className="ledger-label">
                    Azure API Version
                  </label>
                  <input
                    id="cred-api-version"
                    data-testid="cred-api-version-input"
                    type="text"
                    placeholder="2024-10-21"
                    value={addApiVersion}
                    onChange={(e) => {
                      setAddApiVersion(e.target.value);
                      markAddTestStale();
                    }}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                  <p className="ledger-hint">Sent as ?api-version=... to Azure OpenAI.</p>
                </div>
              ) : null}

              <div className={addProvider === 'azure_openai' ? '' : 'sm:col-span-2'}>
                <label htmlFor="cred-expires-at" className="ledger-label">
                  Key Expiry Date (Optional Rotation Reminder)
                </label>
                <input
                  id="cred-expires-at"
                  data-testid="cred-expires-at-input"
                  type="date"
                  value={addExpiresDate}
                  onChange={(e) => setAddExpiresDate(e.target.value)}
                  className="ledger-input font-mono-tabular text-xs"
                />
                <p className="ledger-hint">
                  Tracks scheduled credential rotation in the Vault ledger.
                </p>
              </div>
            </div>
          </div>

          {/* Live Test Result Panel */}
          {addTestResult ? (
            <div
              data-testid="add-credential-test-result"
              className={`rounded-xl border p-4 text-xs space-y-2.5 ${
                addTestResult.ok
                  ? 'border-status-healthy-border bg-positive-soft/40'
                  : 'border-status-blocked-border bg-status-blocked-bg/45'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {addTestResult.ok ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-positive" strokeWidth={2} />
                  ) : (
                    <XCircle className="h-4 w-4 shrink-0 text-status-blocked" strokeWidth={2} />
                  )}
                  <span className="font-semibold text-ink">
                    {addTestResult.ok ? 'Live Connection Verified' : 'Live Connection Failed'}
                  </span>
                  {addTestStale ? (
                    <StatusTag label="Edited — re-test" tone="alert" />
                  ) : null}
                </div>
                <div className="flex items-center gap-2 font-mono-tabular text-[11px] text-mid">
                  {addTestResult.maskedKeyPreview ? (
                    <span className="rounded bg-card px-1.5 py-0.5 border border-line">
                      {addTestResult.maskedKeyPreview}
                    </span>
                  ) : null}
                  <span>{formatLatency(addTestResult.latencyMs)}</span>
                </div>
              </div>

              <p className="leading-relaxed text-ink">{addTestResult.message}</p>

              {addTestResult.remediation ? (
                <p className="rounded-md border border-line bg-card px-2.5 py-1.5 text-[11px] text-mid">
                  <strong>Remediation:</strong> {addTestResult.remediation}
                </p>
              ) : null}

              {addTestResult.discoveredUpstreamModels &&
              addTestResult.discoveredUpstreamModels.length > 0 ? (
                <div className="space-y-1.5 pt-1">
                  <p className="text-[11px] font-medium text-mid">
                    Discovered Upstream Models ({addTestResult.discoveredUpstreamModels.length}):
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {addTestResult.discoveredUpstreamModels.slice(0, 12).map((mid) => (
                      <span
                        key={mid}
                        className="rounded-md border border-line bg-card px-2 py-0.5 font-mono-tabular text-[10.5px] text-ink"
                      >
                        {mid}
                      </span>
                    ))}
                    {addTestResult.discoveredUpstreamModels.length > 12 ? (
                      <span className="font-mono-tabular text-[11px] text-muted">
                        +{addTestResult.discoveredUpstreamModels.length - 12} more
                      </span>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </form>
      </SlideOverDrawer>

      {/* ================================================================= */}
      {/* ROTATE KEY SLIDE-OVER DRAWER (TESTS LIVE FIRST!)                  */}
      {/* ================================================================= */}
      <SlideOverDrawer
        open={rotateTarget !== null}
        onClose={closeRotateDrawer}
        title={rotateTarget ? `Rotate Credential — ${rotateTarget.name}` : 'Rotate Credential'}
        subtitle="New secret is live-tested first before atomically re-binding all connected LiteLLM routes."
        widthClass="max-w-lg"
        testId="rotate-credential-drawer"
        footer={
          <>
            <button
              type="button"
              disabled={rotating}
              onClick={closeRotateDrawer}
              className="ledger-btn-secondary"
            >
              Cancel
            </button>
            <button
              type="button"
              data-testid="btn-test-rotate-credential"
              disabled={rotateTesting || rotating || !rotateTarget}
              onClick={() => {
                if (rotateTarget) void runRotateLiveTest(rotateTarget);
              }}
              className="ledger-btn-secondary text-plot"
            >
              <Play className="h-3.5 w-3.5" strokeWidth={1.75} />
              {rotateTesting ? 'Testing Live…' : 'Test New Key Live'}
            </button>
            <button
              type="submit"
              form="rotate-credential-form"
              data-testid="btn-confirm-rotate-credential"
              disabled={rotating || rotateTesting || !rotateTarget}
              className="ledger-btn-primary"
            >
              <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
              {rotating
                ? 'Rotating Routes…'
                : isRotateTestFreshPass
                  ? 'Rotate Atomically'
                  : 'Test Live & Rotate'}
            </button>
          </>
        }
      >
        {rotateTarget ? (
          <form id="rotate-credential-form" onSubmit={handleConfirmRotate} className="space-y-4">
            {rotateError ? (
              <div
                role="alert"
                data-testid="rotate-credential-error"
                className="flex items-start gap-2.5 rounded-lg border border-status-blocked-border bg-status-blocked-bg/65 px-3.5 py-2.5 text-xs text-status-blocked"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
                <span className="leading-relaxed">{rotateError}</span>
              </div>
            ) : null}

            {/* Current Metadata Summary */}
            <div className="rounded-xl border border-line bg-paper p-3.5 text-xs space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-ink">
                  {formatProviderLabel(rotateTarget.provider)}
                </span>
                <StatusTag
                  label={storageModeBadge(rotateTarget.storageMode).label}
                  tone={storageModeBadge(rotateTarget.storageMode).tone}
                />
              </div>
              <p className="font-mono-tabular text-[11px] text-mid break-all">
                Current: {rotateTarget.secretManagerRef || rotateTarget.maskedKeyPreview || '—'}
              </p>
              <p className="text-[11px] text-muted">
                Atomically re-binds{' '}
                <strong className="font-mono-tabular text-ink">
                  {rotateTarget.boundModelCount ?? 0}
                </strong>{' '}
                active LiteLLM model route{(rotateTarget.boundModelCount ?? 0) === 1 ? '' : 's'}{' '}
                only after live verification passes.
              </p>
            </div>

            {rotateTarget.storageMode === 'gcp_secret_manager' ? (
              <div>
                <label htmlFor="rotate-secret-ref" className="ledger-label">
                  New GCP Secret Manager Ref / Version
                </label>
                <input
                  id="rotate-secret-ref"
                  data-testid="rotate-secret-ref-input"
                  type="text"
                  required
                  placeholder="projects/<project>/secrets/agy-ext-.../versions/2"
                  value={rotateSecretRef}
                  onChange={(e) => setRotateSecretRef(e.target.value)}
                  className="ledger-input font-mono-tabular text-xs"
                />
                <p className="ledger-hint">
                  Point to a new pinned secret version or <code className="font-mono-tabular">/versions/latest</code>.
                </p>
              </div>
            ) : (
              <div>
                <label htmlFor="rotate-api-key" className="ledger-label">
                  Replacement Provider API Key (Write-Only)
                </label>
                <div className="relative">
                  <input
                    id="rotate-api-key"
                    data-testid="rotate-api-key-input"
                    type={showRotateApiKey ? 'text' : 'password'}
                    required
                    disabled={!allowManagedVaultApiKeys}
                    autoComplete="new-password"
                    spellCheck={false}
                    placeholder="sk-..."
                    value={rotateApiKey}
                    onChange={(e) => setRotateApiKey(e.target.value)}
                    className="ledger-input pr-10 font-mono-tabular text-xs"
                  />
                  <button
                    type="button"
                    aria-label={showRotateApiKey ? 'Hide API key' : 'Show API key'}
                    onClick={() => setShowRotateApiKey((prev) => !prev)}
                    className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-muted hover:text-ink"
                  >
                    {showRotateApiKey ? (
                      <EyeOff className="h-3.5 w-3.5" strokeWidth={1.75} />
                    ) : (
                      <Eye className="h-3.5 w-3.5" strokeWidth={1.75} />
                    )}
                  </button>
                </div>
                <p className="ledger-hint">
                  Tested live first, then encrypted into bound LiteLLM model routes.
                </p>
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="rotate-expires-at" className="ledger-label">
                  New Expiry Date (Optional)
                </label>
                <input
                  id="rotate-expires-at"
                  type="date"
                  value={rotateExpiresDate}
                  onChange={(e) => setRotateExpiresDate(e.target.value)}
                  className="ledger-input font-mono-tabular text-xs"
                />
              </div>
              <div>
                <label htmlFor="rotate-reason" className="ledger-label">
                  Audit Reason (Optional)
                </label>
                <input
                  id="rotate-reason"
                  type="text"
                  maxLength={250}
                  placeholder="Scheduled 90-day key rotation"
                  value={rotateReason}
                  onChange={(e) => setRotateReason(e.target.value)}
                  className="ledger-input text-xs"
                />
              </div>
            </div>

            {rotateTestResult ? (
              <div
                data-testid="rotate-credential-test-result"
                className={`rounded-xl border p-3.5 text-xs space-y-2 ${
                  rotateTestResult.ok && isRotateTestFreshPass
                    ? 'border-status-healthy-border bg-positive-soft/40'
                    : rotateTestResult.ok
                      ? 'border-status-alert-border bg-status-alert-bg/45'
                      : 'border-status-blocked-border bg-status-blocked-bg/45'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
                    {rotateTestResult.ok && isRotateTestFreshPass ? (
                      <CheckCircle2 className="h-4 w-4 text-positive" strokeWidth={2} />
                    ) : (
                      <XCircle className="h-4 w-4 text-status-blocked" strokeWidth={2} />
                    )}
                    {rotateTestResult.ok && isRotateTestFreshPass
                      ? 'Replacement Key Verified — Ready to Rotate'
                      : rotateTestResult.ok
                        ? 'Input changed — re-test required before rotate'
                        : 'Replacement Key Verification Failed'}
                  </span>
                  <span className="font-mono-tabular text-[11px] text-mid">
                    {formatLatency(rotateTestResult.latencyMs)}
                  </span>
                </div>
                <p className="text-ink">{rotateTestResult.message}</p>
                {rotateTestResult.maskedKeyPreview ? (
                  <p className="font-mono-tabular text-[11px] text-mid">
                    New Fingerprint: {rotateTestResult.maskedKeyPreview}
                  </p>
                ) : null}
                {rotateTestResult.remediation ? (
                  <p className="rounded border border-line bg-card px-2.5 py-1.5 text-[11px] text-mid">
                    {rotateTestResult.remediation}
                  </p>
                ) : null}
              </div>
            ) : null}
          </form>
        ) : null}
      </SlideOverDrawer>
    </div>
  );
}
