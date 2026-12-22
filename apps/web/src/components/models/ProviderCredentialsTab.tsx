import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ModelProvider,
  ProviderCredential,
  ProviderCredentialStorageMode,
  ProviderCredentialTestResponse,
} from '@agy/shared';
import {
  SAFE_SECRET_MANAGER_REF_REGEX,
  containsEnvInterpolation,
  isSafeHttpsIssuerUrl,
} from '@agy/shared';
import { CheckCircle2, Eye, EyeOff, Play, RotateCcw, XCircle } from 'lucide-react';
import {
  ApiError,
  createProviderCredential,
  deleteProviderCredential,
  getProviderCredentials,
  rotateProviderCredential,
  testProviderCredential,
} from '../../api/client';
import { formatHumanDate } from '../finops/finopsFormat';
import {
  formatLatency,
  formatProviderLabel,
  formatRelativeTime,
  pluralize,
} from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import { MenuButton, type MenuItem } from '../ui/Menu';
import { EmptyNote, LoadError, Skeleton } from '../ui/Page';

export interface ProviderCredentialsTabProps {
  canManageCredentials?: boolean;
  credentials?: ProviderCredential[];
  allowManagedVaultApiKeys?: boolean;
  gcpProjectId?: string | null;
  gatewayServiceAccountEmail?: string | null;
  addDrawerOpen?: boolean;
  onAddDrawerOpenChange?: (open: boolean) => void;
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
  anthropic: 'https://api.anthropic.com (optional)',
  openai: 'https://api.openai.com/v1 (optional)',
  xai: 'https://api.x.ai/v1 (optional)',
  azure_openai: 'https://<resource-name>.openai.azure.com (required)',
  deepseek: 'https://api.deepseek.com/v1 (optional)',
  mistral: 'https://api.mistral.ai/v1 (optional)',
  meta: 'https://api.llama.com/compat/v1 (optional)',
  custom_openai: 'https://llm-gateway.example.com/v1 (required)',
  google: 'https://generativelanguage.googleapis.com (optional)',
};

function dateInputToIsoEndOfDay(dateStr: string): string | null {
  const trimmed = dateStr.trim();
  if (!trimmed || !/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  return `${trimmed}T23:59:59Z`;
}

function isoToDateInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso.trim());
  return match ? match[1] : '';
}

function storageModeLabel(mode: ProviderCredentialStorageMode): string {
  switch (mode) {
    case 'gcp_adc_keyless':
      return 'Keyless Google Cloud (ADC)';
    case 'gcp_secret_manager':
      return 'Secret Manager';
    case 'litellm_encrypted_vault':
      return 'Encrypted vault';
  }
}

function validateSecretManagerRefClient(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'Enter a Google Cloud Secret Manager reference (projects/<project>/secrets/agy-ext-<name>/versions/latest).';
  }
  if (containsEnvInterpolation(trimmed)) {
    return 'Environment variable interpolation is not allowed.';
  }
  if (!SAFE_SECRET_MANAGER_REF_REGEX.test(trimmed)) {
    return 'Secret reference must match projects/<project>/secrets/agy-ext-<name>[/versions/<num|latest>].';
  }
  const secretMatch = /\/secrets\/([^/]+)/.exec(trimmed);
  if (!secretMatch || !secretMatch[1].startsWith('agy-ext-')) {
    return 'External secrets must start with agy-ext- so platform secrets stay protected.';
  }
  return null;
}

function validateApiBaseClient(raw: string, provider: ModelProvider): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    if (provider === 'azure_openai' || provider === 'custom_openai') {
      return `An https:// API base address is required for ${formatProviderLabel(provider)}.`;
    }
    return null;
  }
  if (containsEnvInterpolation(trimmed)) {
    return 'API base address cannot contain environment variable interpolation.';
  }
  if (!isSafeHttpsIssuerUrl(trimmed)) {
    return 'API base address must be a public https:// address.';
  }
  return null;
}

function expiryMeta(expiresAt: string | null | undefined): {
  label: string;
  tone: 'plain' | 'alert' | 'blocked';
} {
  if (!expiresAt) return { label: 'No expiry set', tone: 'plain' };
  const ts = Date.parse(expiresAt);
  if (Number.isNaN(ts)) return { label: expiresAt, tone: 'plain' };
  const days = Math.ceil((ts - Date.now()) / 86_400_000);
  if (days < 0) return { label: `Expired (${formatHumanDate(expiresAt)})`, tone: 'blocked' };
  if (days <= 30) return { label: `Expires ${formatHumanDate(expiresAt)}`, tone: 'alert' };
  return { label: formatHumanDate(expiresAt), tone: 'plain' };
}

export function ProviderCredentialsTab({
  canManageCredentials = true,
  credentials: externalCredentials,
  allowManagedVaultApiKeys: externalAllowVault,
  gcpProjectId = null,
  gatewayServiceAccountEmail = null,
  addDrawerOpen,
  onAddDrawerOpenChange,
  onCredentialsChanged,
}: ProviderCredentialsTabProps) {
  const { pushToast } = useToast();

  const [credentials, setCredentials] = useState<ProviderCredential[]>(externalCredentials ?? []);
  const [allowManagedVaultApiKeys, setAllowManagedVaultApiKeys] = useState<boolean>(
    externalAllowVault ?? false,
  );
  const [loading, setLoading] = useState<boolean>(externalCredentials === undefined);
  const [error, setError] = useState<string | null>(null);

  const [testingAdc, setTestingAdc] = useState(false);
  const [adcProbeResult, setAdcProbeResult] = useState<ProviderCredentialTestResponse | null>(null);
  const [testingRowId, setTestingRowId] = useState<string | null>(null);

  // Add drawer
  const [internalAddOpen, setInternalAddOpen] = useState(false);
  const addOpen = addDrawerOpen !== undefined ? addDrawerOpen : internalAddOpen;
  const setAddOpen = useCallback(
    (next: boolean) => {
      if (onAddDrawerOpenChange) onAddDrawerOpenChange(next);
      else setInternalAddOpen(next);
    },
    [onAddDrawerOpenChange],
  );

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

  // Rotate drawer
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

  // Delete dialog
  const [deleteTarget, setDeleteTarget] = useState<ProviderCredential | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadCredentials = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const res = await getProviderCredentials();
      setCredentials(res.credentials);
      setAllowManagedVaultApiKeys(res.allowManagedVaultApiKeys);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Provider keys could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCredentials(externalCredentials !== undefined);
  }, [loadCredentials, externalCredentials]);

  // Reset Add drawer fields whenever it opens
  useEffect(() => {
    if (!addOpen) return;
    setAddStorageMode('gcp_secret_manager');
    setAddProvider('anthropic');
    setAddName('');
    setAddSecretRef(
      gcpProjectId
        ? `projects/${gcpProjectId}/secrets/agy-ext-anthropic-prod/versions/latest`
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
  }, [addOpen, gcpProjectId]);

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

  function closeAddDrawer() {
    if (addSaving) return;
    setAddApiKey('');
    setShowAddApiKey(false);
    setAddOpen(false);
  }

  function markAddTestStale() {
    if (addTestResult) setAddTestStale(true);
  }

  function validateAddForm(): string | null {
    if (addName.trim().length < 2) return 'Enter a display name of at least 2 characters.';
    const baseErr = validateApiBaseClient(addApiBase, addProvider);
    if (baseErr) return baseErr;

    if (addStorageMode === 'gcp_secret_manager') {
      return validateSecretManagerRefClient(addSecretRef);
    }
    if (!allowManagedVaultApiKeys) {
      return 'Managed encrypted vault keys are turned off in Guardrails. Use Google Cloud Secret Manager instead.';
    }
    if (addApiKey.trim().length < 4) {
      return 'Enter a valid provider API key.';
    }
    if (containsEnvInterpolation(addApiKey)) {
      return 'API key cannot contain environment variable interpolation.';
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
    } else {
      if (!allowManagedVaultApiKeys) {
        setAddError('Managed encrypted vault keys are turned off in Guardrails.');
        return;
      }
      if (addApiKey.trim().length < 4) {
        setAddError('Enter an API key before testing.');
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
      setAddError(err instanceof Error ? err.message : 'Connection test failed.');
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
        title: `Saved provider key "${created.name}"`,
        description: 'Raw API keys are never shown again after saving.',
      });
      await loadCredentials(true);
      await onCredentialsChanged?.();
    } catch (err) {
      setAddError(err instanceof Error ? err.message : 'Could not save provider key.');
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
        title: res.ok ? 'Google Cloud Vertex AI access verified' : 'Google Cloud access check failed',
        description: res.message,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Connection test failed',
        description: err instanceof Error ? err.message : 'Could not verify Google Cloud access.',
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
          : `Test failed for "${cred.name}"`,
        description: res.message,
      });
      await loadCredentials(true);
      await onCredentialsChanged?.();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Test failed',
        description: err instanceof Error ? err.message : 'Could not test provider key.',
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
    } else {
      if (!allowManagedVaultApiKeys) {
        setRotateError('Managed encrypted vault keys are turned off in Guardrails.');
        return false;
      }
      if (rotateApiKey.trim().length < 4) {
        setRotateError('Enter the replacement API key before testing.');
        return false;
      }
      if (containsEnvInterpolation(rotateApiKey)) {
        setRotateError('Replacement API key cannot contain environment variable interpolation.');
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
      if (!res.ok) setRotateError(res.message);
      return res.ok;
    } catch (err) {
      setRotateError(err instanceof Error ? err.message : 'Replacement key test failed.');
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
            ? `Verified and updated ${pluralize(boundCount, 'connected model')}.`
            : 'Verified and updated the saved key reference.',
      });
      await loadCredentials(true);
      await onCredentialsChanged?.();
    } catch (err) {
      setRotateError(err instanceof Error ? err.message : 'Could not rotate provider key.');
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
        title: `Deleted provider key "${deleteTarget.name}"`,
      });
      setDeleteTarget(null);
      await loadCredentials(true);
      await onCredentialsChanged?.();
    } catch (err) {
      setDeleteError(
        err instanceof ApiError && err.code === 'CREDENTIAL_IN_USE'
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Could not delete provider key.',
      );
    } finally {
      setDeleting(false);
    }
  }

  if (loading && credentials.length === 0) {
    return <Skeleton className="h-60 w-full" />;
  }

  if (error && credentials.length === 0) {
    return <LoadError what="Provider keys" detail={error} onRetry={() => void loadCredentials(false)} />;
  }

  return (
    <div className="space-y-5" data-testid="provider-credentials-tab">
      <div className="flex flex-wrap items-center justify-between gap-2 text-small text-mid">
        <p>
          Raw API keys are never displayed after saving.{' '}
          {allowManagedVaultApiKeys
            ? 'Both Google Cloud Secret Manager references and managed encrypted vault keys are allowed.'
            : 'Only Google Cloud Secret Manager references are allowed by Guardrails policy.'}
        </p>
      </div>

      <div className="relative overflow-x-auto rounded-xl border border-line bg-card">
        <table className="w-full border-collapse text-left text-body">
          <thead>
            <tr>
              <th scope="col" className="ledger-th">
                Provider and name
              </th>
              <th scope="col" className="ledger-th">
                Storage
              </th>
              <th scope="col" className="ledger-th">
                Key reference
              </th>
              <th scope="col" className="ledger-th text-right">
                Models
              </th>
              <th scope="col" className="ledger-th">
                Expiry
              </th>
              <th scope="col" className="ledger-th">
                Status
              </th>
              <th scope="col" aria-label="Actions" className="ledger-th text-right" />
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {/* Built-in keyless Google Cloud ADC row */}
            <tr data-testid="credential-row-gcp-adc-keyless" className="hover:bg-surface-hover">
              <td className="px-3.5 py-3 align-top">
                <p className="font-semibold text-ink">Google Cloud Vertex AI</p>
                <p className="mt-0.5 text-small text-muted">
                  {gatewayServiceAccountEmail || gcpProjectId || 'Built-in service account'}
                </p>
              </td>
              <td className="px-3.5 py-3 align-top text-small text-ink">
                Keyless Google Cloud (ADC)
              </td>
              <td className="px-3.5 py-3 align-top text-small text-muted">No key needed</td>
              <td className="px-3.5 py-3 text-right align-top text-small whitespace-nowrap text-ink">
                All Vertex AI
              </td>
              <td className="px-3.5 py-3 align-top text-small text-muted">Does not expire</td>
              <td className="px-3.5 py-3 align-top whitespace-nowrap">
                {adcProbeResult && !adcProbeResult.ok ? (
                  <StatusTag label="Needs attention" tone="alert" />
                ) : adcProbeResult?.ok ? (
                  <span className="text-small text-positive">
                    Verified ({formatLatency(adcProbeResult.latencyMs)})
                  </span>
                ) : (
                  <span className="text-small text-ink">Active</span>
                )}
              </td>
              <td className="px-3.5 py-3 text-right align-top whitespace-nowrap">
                <button
                  type="button"
                  data-testid="btn-test-adc-keyless"
                  disabled={testingAdc}
                  onClick={() => void handleTestAdcKeyless()}
                  className="ledger-btn-secondary"
                >
                  {testingAdc ? 'Testing…' : 'Test'}
                </button>
              </td>
            </tr>

            {/* External provider keys */}
            {externalOnlyCredentials.map((cred) => {
              const isSecretManager = cred.storageMode === 'gcp_secret_manager';
              const boundCount = cred.boundModelCount ?? 0;
              const exp = expiryMeta(cred.expiresAt);
              const referenceDisplay =
                cred.secretManagerRef || cred.maskedKeyPreview || 'Encrypted key';

              const menuItems: MenuItem[] = [];
              if (canManageCredentials) {
                if (isSecretManager) {
                  menuItems.push({
                    id: 'rotate',
                    label: 'Rotate key',
                    onSelect: () => openRotateDrawer(cred),
                  });
                }
                menuItems.push({
                  id: 'delete',
                  label: 'Delete key',
                  danger: true,
                  onSelect: () => {
                    setDeleteError(null);
                    setDeleteTarget(cred);
                  },
                });
              }

              return (
                <tr
                  key={cred.credentialId}
                  data-testid={`credential-row-${cred.credentialId}`}
                  className="hover:bg-surface-hover"
                >
                  <td className="px-3.5 py-3 align-top">
                    <p className="font-semibold text-ink">{cred.name}</p>
                    <p className="mt-0.5 text-small text-muted">
                      {formatProviderLabel(cred.provider)}
                      {cred.apiBase ? ` · ${cred.apiBase}` : ''}
                    </p>
                  </td>
                  <td className="px-3.5 py-3 align-top text-small text-ink">
                    {storageModeLabel(cred.storageMode)}
                  </td>
                  <td className="max-w-[220px] px-3.5 py-3 align-top">
                    <span
                      title={referenceDisplay}
                      className="block truncate font-code text-caption text-mid"
                    >
                      {referenceDisplay}
                    </span>
                  </td>
                  <td className="px-3.5 py-3 text-right align-top font-mono-tabular text-small whitespace-nowrap text-ink">
                    {boundCount}
                  </td>
                  <td className="px-3.5 py-3 align-top text-small whitespace-nowrap">
                    <span
                      className={
                        exp.tone === 'blocked'
                          ? 'font-medium text-status-blocked'
                          : exp.tone === 'alert'
                            ? 'font-medium text-status-alert'
                            : 'text-muted'
                      }
                    >
                      {exp.label}
                    </span>
                  </td>
                  <td className="px-3.5 py-3 align-top whitespace-nowrap">
                    {cred.status === 'error' ? (
                      <StatusTag label="Error" tone="blocked" />
                    ) : cred.status === 'unverified' ? (
                      <StatusTag label="Unverified" tone="alert" />
                    ) : cred.status === 'disabled' ? (
                      <StatusTag label="Disabled" tone="neutral" />
                    ) : (
                      <span className="text-small text-ink">
                        Verified
                        {cred.lastTestedAt ? (
                          <span className="ml-1 text-caption text-muted">
                            · {formatRelativeTime(cred.lastTestedAt)}
                          </span>
                        ) : null}
                      </span>
                    )}
                  </td>
                  <td className="px-3.5 py-3 text-right align-top whitespace-nowrap">
                    {canManageCredentials ? (
                      <div className="inline-flex items-center justify-end gap-1.5">
                        {isSecretManager ? (
                          <button
                            type="button"
                            data-testid={`test-credential-${cred.credentialId}`}
                            disabled={testingRowId === cred.credentialId}
                            onClick={() => void handleTestExistingCredential(cred)}
                            className="ledger-btn-secondary"
                          >
                            {testingRowId === cred.credentialId ? 'Testing…' : 'Test'}
                          </button>
                        ) : (
                          <button
                            type="button"
                            data-testid={`rotate-credential-${cred.credentialId}`}
                            onClick={() => openRotateDrawer(cred)}
                            className="ledger-btn-secondary"
                          >
                            Rotate
                          </button>
                        )}
                        <MenuButton
                          label={`More actions for ${cred.name}`}
                          icon
                          items={menuItems}
                        />
                      </div>
                    ) : (
                      <span className="text-small text-muted">View only</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {externalOnlyCredentials.length === 0 ? (
        <EmptyNote
          title="No external provider keys added"
          body="Models hosted on Vertex AI use Google Cloud access automatically. Add a provider key only when connecting a third-party model vendor directly."
        />
      ) : null}

      {/* Add External Credential Drawer */}
      <SlideOverDrawer
        open={addOpen}
        onClose={closeAddDrawer}
        title="Add provider key"
        subtitle="Test the connection before saving. Raw API keys are never stored in plain text or shown again."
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
              className="ledger-btn-secondary"
            >
              <Play className="size-3.5" aria-hidden="true" />
              {addTesting ? 'Testing…' : 'Test connection'}
            </button>
            <button
              type="submit"
              form="add-credential-form"
              data-testid="btn-save-credential"
              disabled={addSaving || addTesting}
              className="ledger-btn-primary"
            >
              {addSaving ? 'Saving…' : 'Save key'}
            </button>
          </>
        }
      >
        <form id="add-credential-form" onSubmit={handleSaveCredential} className="space-y-5">
          {addError ? (
            <div
              role="alert"
              data-testid="add-credential-error"
              className="border-l-2 border-status-blocked pl-3 text-body text-status-blocked"
            >
              {addError}
            </div>
          ) : null}

          <div className="space-y-2">
            <span className="ledger-label whitespace-normal">Storage method</span>
            <div
              className="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
              role="radiogroup"
              aria-label="Storage method"
            >
              <button
                type="button"
                role="radio"
                aria-checked={addStorageMode === 'gcp_secret_manager'}
                data-testid="storage-mode-gcp_secret_manager"
                onClick={() => {
                  setAddStorageMode('gcp_secret_manager');
                  setAddApiKey('');
                  setAddError(null);
                  markAddTestStale();
                }}
                className={`rounded-xl border p-3.5 text-left transition-colors ${
                  addStorageMode === 'gcp_secret_manager'
                    ? 'border-plot bg-accent-subtle/50'
                    : 'border-line bg-card hover:bg-surface-hover'
                }`}
              >
                <p className="text-body font-semibold text-ink">Google Cloud Secret Manager</p>
                <p className="mt-1 text-caption text-mid">
                  Recommended. Point to an <code className="font-code">agy-ext-*</code> secret in
                  Google Cloud.
                </p>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={addStorageMode === 'litellm_encrypted_vault'}
                data-testid="storage-mode-litellm_encrypted_vault"
                disabled={!allowManagedVaultApiKeys}
                onClick={() => {
                  if (!allowManagedVaultApiKeys) return;
                  setAddStorageMode('litellm_encrypted_vault');
                  setAddError(null);
                  markAddTestStale();
                }}
                className={`rounded-xl border p-3.5 text-left transition-colors ${
                  !allowManagedVaultApiKeys
                    ? 'cursor-not-allowed border-line bg-paper opacity-60'
                    : addStorageMode === 'litellm_encrypted_vault'
                      ? 'border-plot bg-accent-subtle/50'
                      : 'border-line bg-card hover:bg-surface-hover'
                }`}
              >
                <p className="text-body font-semibold text-ink">Managed encrypted vault</p>
                <p className="mt-1 text-caption text-mid">
                  {allowManagedVaultApiKeys
                    ? 'Write-only key stored encrypted; only a masked hint stays visible.'
                    : 'Turned off in Guardrails. Use Google Cloud Secret Manager.'}
                </p>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="cred-provider" className="ledger-label whitespace-normal">
                Provider
              </label>
              <select
                id="cred-provider"
                data-testid="cred-provider-select"
                value={addProvider}
                onChange={(e) => {
                  setAddProvider(e.target.value as ModelProvider);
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
              <label htmlFor="cred-display-name" className="ledger-label whitespace-normal">
                Name
              </label>
              <input
                id="cred-display-name"
                data-testid="cred-display-name-input"
                type="text"
                required
                minLength={2}
                maxLength={120}
                placeholder="e.g. Anthropic production key"
                value={addName}
                onChange={(e) => setAddName(e.target.value)}
                className="ledger-input"
              />
            </div>
          </div>

          {addStorageMode === 'gcp_secret_manager' ? (
            <div>
              <label htmlFor="cred-secret-ref" className="ledger-label whitespace-normal">
                Secret Manager reference
              </label>
              <input
                id="cred-secret-ref"
                data-testid="cred-secret-ref-input"
                type="text"
                required
                placeholder={`projects/${gcpProjectId || 'my-project'}/secrets/agy-ext-${addProvider}-prod/versions/latest`}
                value={addSecretRef}
                onChange={(e) => {
                  setAddSecretRef(e.target.value);
                  markAddTestStale();
                }}
                className="ledger-input font-code"
              />
              <p className="ledger-hint">
                Secret names must begin with <code className="font-code">agy-ext-</code>.
              </p>
            </div>
          ) : (
            <div>
              <label htmlFor="cred-api-key" className="ledger-label whitespace-normal">
                Provider API key
              </label>
              <div className="relative">
                <input
                  id="cred-api-key"
                  data-testid="cred-api-key-input"
                  type={showAddApiKey ? 'text' : 'password'}
                  required
                  autoComplete="new-password"
                  spellCheck={false}
                  placeholder="sk-…"
                  value={addApiKey}
                  onChange={(e) => {
                    setAddApiKey(e.target.value);
                    markAddTestStale();
                  }}
                  className="ledger-input pr-10 font-code"
                />
                <button
                  type="button"
                  aria-label={showAddApiKey ? 'Hide API key' : 'Show API key'}
                  onClick={() => setShowAddApiKey((prev) => !prev)}
                  className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-muted hover:text-ink"
                >
                  {showAddApiKey ? (
                    <EyeOff className="size-4" aria-hidden="true" />
                  ) : (
                    <Eye className="size-4" aria-hidden="true" />
                  )}
                </button>
              </div>
              <p className="ledger-hint">
                Stored encrypted; only a masked preview (such as <code className="font-code">sk-...9f2A</code>) is kept.
              </p>
            </div>
          )}

          <div className="space-y-4 border-t border-line pt-4">
            <div>
              <label htmlFor="cred-api-base" className="ledger-label whitespace-normal">
                API base address{' '}
                {addProvider === 'azure_openai' || addProvider === 'custom_openai'
                  ? '(required)'
                  : '(optional)'}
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
                className="ledger-input font-code"
              />
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {addProvider === 'azure_openai' ? (
                <div>
                  <label htmlFor="cred-api-version" className="ledger-label whitespace-normal">
                    Azure API version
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
                    className="ledger-input font-code"
                  />
                </div>
              ) : null}

              <div className={addProvider === 'azure_openai' ? '' : 'sm:col-span-2'}>
                <label htmlFor="cred-expires-at" className="ledger-label whitespace-normal">
                  Expiry date (optional)
                </label>
                <input
                  id="cred-expires-at"
                  data-testid="cred-expires-at-input"
                  type="date"
                  value={addExpiresDate}
                  onChange={(e) => setAddExpiresDate(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">
                  Shows a reminder on System health 30 days before the key expires.
                </p>
              </div>
            </div>
          </div>

          {addTestResult ? (
            <div
              data-testid="add-credential-test-result"
              className="space-y-1.5 rounded-xl border border-line bg-paper p-3.5 text-small"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
                  {addTestResult.ok ? (
                    <CheckCircle2 className="size-4 text-positive" aria-hidden="true" />
                  ) : (
                    <XCircle className="size-4 text-status-blocked" aria-hidden="true" />
                  )}
                  {addTestResult.ok ? 'Connection verified' : 'Connection failed'}
                </span>
                <span className="font-mono-tabular text-caption text-muted">
                  {formatLatency(addTestResult.latencyMs)}
                </span>
              </div>
              <p className="text-mid">{addTestResult.message}</p>
              {addTestStale ? (
                <p className="text-caption text-status-alert">
                  Details changed since this test. Run Test connection again before saving.
                </p>
              ) : null}
            </div>
          ) : null}
        </form>
      </SlideOverDrawer>

      {/* Rotate Key Drawer */}
      <SlideOverDrawer
        open={rotateTarget !== null}
        onClose={closeRotateDrawer}
        title={rotateTarget ? `Rotate ${rotateTarget.name}` : 'Rotate key'}
        subtitle="The replacement key is tested first before updating any connected models."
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
              className="ledger-btn-secondary"
            >
              <Play className="size-3.5" aria-hidden="true" />
              {rotateTesting ? 'Testing…' : 'Test new key'}
            </button>
            <button
              type="submit"
              form="rotate-credential-form"
              data-testid="btn-confirm-rotate-credential"
              disabled={rotating || rotateTesting || !rotateTarget}
              className="ledger-btn-primary"
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              {rotating
                ? 'Rotating…'
                : isRotateTestFreshPass
                  ? 'Rotate key'
                  : 'Test and rotate'}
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
                className="border-l-2 border-status-blocked pl-3 text-body text-status-blocked"
              >
                {rotateError}
              </div>
            ) : null}

            <p className="text-small text-mid">
              {formatProviderLabel(rotateTarget.provider)} ·{' '}
              {pluralize(rotateTarget.boundModelCount ?? 0, 'connected model')} will switch over
              automatically once verification passes.
            </p>

            {rotateTarget.storageMode === 'gcp_secret_manager' ? (
              <div>
                <label htmlFor="rotate-secret-ref" className="ledger-label whitespace-normal">
                  New Secret Manager reference or version
                </label>
                <input
                  id="rotate-secret-ref"
                  data-testid="rotate-secret-ref-input"
                  type="text"
                  required
                  value={rotateSecretRef}
                  onChange={(e) => setRotateSecretRef(e.target.value)}
                  className="ledger-input font-code"
                />
              </div>
            ) : (
              <div>
                <label htmlFor="rotate-api-key" className="ledger-label whitespace-normal">
                  Replacement API key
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
                    placeholder="sk-…"
                    value={rotateApiKey}
                    onChange={(e) => setRotateApiKey(e.target.value)}
                    className="ledger-input pr-10 font-code"
                  />
                  <button
                    type="button"
                    aria-label={showRotateApiKey ? 'Hide API key' : 'Show API key'}
                    onClick={() => setShowRotateApiKey((prev) => !prev)}
                    className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-muted hover:text-ink"
                  >
                    {showRotateApiKey ? (
                      <EyeOff className="size-4" aria-hidden="true" />
                    ) : (
                      <Eye className="size-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="rotate-expires-at" className="ledger-label whitespace-normal">
                  New expiry date (optional)
                </label>
                <input
                  id="rotate-expires-at"
                  type="date"
                  value={rotateExpiresDate}
                  onChange={(e) => setRotateExpiresDate(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="rotate-reason" className="ledger-label whitespace-normal">
                  Reason (optional)
                </label>
                <input
                  id="rotate-reason"
                  type="text"
                  maxLength={250}
                  placeholder="Scheduled key rotation"
                  value={rotateReason}
                  onChange={(e) => setRotateReason(e.target.value)}
                  className="ledger-input"
                />
              </div>
            </div>

            {rotateTestResult ? (
              <div
                data-testid="rotate-credential-test-result"
                className="space-y-1.5 rounded-xl border border-line bg-paper p-3.5 text-small"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
                    {rotateTestResult.ok && isRotateTestFreshPass ? (
                      <CheckCircle2 className="size-4 text-positive" aria-hidden="true" />
                    ) : (
                      <XCircle className="size-4 text-status-blocked" aria-hidden="true" />
                    )}
                    {rotateTestResult.ok && isRotateTestFreshPass
                      ? 'Replacement key verified'
                      : rotateTestResult.ok
                        ? 'Input changed — test again'
                        : 'Verification failed'}
                  </span>
                  <span className="font-mono-tabular text-caption text-muted">
                    {formatLatency(rotateTestResult.latencyMs)}
                  </span>
                </div>
                <p className="text-mid">{rotateTestResult.message}</p>
              </div>
            ) : null}
          </form>
        ) : null}
      </SlideOverDrawer>

      {/* Delete confirmation dialog */}
      {deleteTarget ? (
        <Dialog
          title={
            (deleteTarget.boundModelCount ?? 0) > 0
              ? `Cannot delete "${deleteTarget.name}"`
              : `Delete "${deleteTarget.name}"?`
          }
          busy={deleting}
          onClose={() => {
            setDeleteTarget(null);
            setDeleteError(null);
          }}
          testId="delete-credential-confirm-banner"
          footer={
            <>
              <button
                type="button"
                disabled={deleting}
                onClick={() => {
                  setDeleteTarget(null);
                  setDeleteError(null);
                }}
                className="ledger-btn-secondary"
              >
                {(deleteTarget.boundModelCount ?? 0) > 0 ? 'Close' : 'Cancel'}
              </button>
              {(deleteTarget.boundModelCount ?? 0) === 0 ? (
                <button
                  type="button"
                  data-testid="btn-confirm-delete-credential"
                  disabled={deleting}
                  onClick={() => void handleConfirmDelete()}
                  className="ledger-btn-danger"
                >
                  {deleting ? 'Deleting…' : 'Delete key'}
                </button>
              ) : null}
            </>
          }
        >
          <div className="space-y-2 text-body text-mid">
            {(deleteTarget.boundModelCount ?? 0) > 0 ? (
              <p>
                <strong className="text-ink">
                  {pluralize(deleteTarget.boundModelCount ?? 0, 'model')}
                </strong>{' '}
                still use this key. Update or remove those models first before deleting the key.
              </p>
            ) : (
              <p>
                This removes the key reference from the console. Any underlying secret stored in
                Google Cloud Secret Manager stays untouched.
              </p>
            )}
            {deleteError ? (
              <p data-testid="delete-credential-error" className="text-status-blocked">
                {deleteError}
              </p>
            ) : null}
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}
