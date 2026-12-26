import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  EnableModelGardenModelResponse,
  EnableModelGardenStatus,
  EnableModelGardenStep,
  ModelCatalogEntry,
  ModelGardenDataSharingProvider,
  ModelGardenEnablementActionCode,
  ModelGardenEnablementStatus,
  ModelGardenModelStatusResponse,
  ModelGardenPreset,
  ModelProvider,
} from '@agy/shared';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileText,
  MinusCircle,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  XCircle,
} from 'lucide-react';
import { enableModelGardenModel, getModelGardenStatus } from '../../api/client';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatProviderLabel } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { Callout } from '../ui/Callout';
import { Chip, IconTile } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { VendorMark } from '../ui/Face';
import { Skeleton } from '../ui/Page';
import type { Tone } from '../ui/tones';

export interface EnableModelGardenTarget {
  publisher: string;
  modelSlug: string;
  displayName?: string;
  provider?: ModelProvider | string;
  location?: string;
  projectId?: string | null;
  partnerServiceName?: string | null;
  consoleEnableUrl?: string | null;
  requiresDataSharingProvider?: ModelGardenDataSharingProvider | null;
  gcpEnablementStatus?: ModelGardenEnablementStatus;
  requiredActionCode?: ModelGardenEnablementActionCode | null;
  requiredActionMessage?: string | null;
  triedLocations?: string[] | null;
  rawDetail?: string | null;
}

export interface DetectedEnablementAction {
  code: ModelGardenEnablementActionCode;
  provider: ModelGardenDataSharingProvider | null;
  partnerServiceName: string | null;
  buttonLabel: string;
}

export interface EnablementSubmitState {
  selectedStepCount: number;
  requiresConsent: boolean;
  canSubmit: boolean;
  showConsoleFallback: boolean;
}

export interface EnableModelGardenDialogProps {
  open: boolean;
  target: EnableModelGardenTarget | null;
  onClose: () => void;
  /** Called once Vertex AI enablement succeeds (`enabled` or `already_enabled`). */
  onEnabled?: (res: EnableModelGardenModelResponse) => void | Promise<void>;
  /** Optional follow-up CTA shown after enablement succeeds (e.g. "Test & Activate in Gateway"). */
  afterEnabledActionLabel?: string;
  onAfterEnabledAction?: () => void | Promise<void>;
}

const PROVIDER_TO_PUBLISHER_SLUG: Record<string, string> = {
  google: 'google',
  anthropic: 'anthropic',
  openai: 'openai',
  xai: 'xai',
  meta: 'meta',
  mistral: 'mistralai',
  deepseek: 'deepseek-ai',
  qwen: 'qwen',
  ai21: 'ai21',
  zai: 'zai-org',
  writer: 'writer',
  moonshot: 'moonshotai',
  minimax: 'minimaxai',
};

const PARTNER_SERVICE_RE = /\b([a-z0-9][a-z0-9.-]{1,120}\.cloudpartnerservices\.goog)\b/i;

export function inferVertexPublisherSlug(providerOrPublisher?: string | null): string {
  const raw = (providerOrPublisher ?? '').trim().toLowerCase();
  if (!raw || raw === 'vertex_partner') return 'google';
  return PROVIDER_TO_PUBLISHER_SLUG[raw] ?? raw;
}

export function parsePublisherAndSlug(input: {
  publisher?: string | null;
  provider?: string | null;
  upstreamModelId?: string | null;
  resourceName?: string | null;
  modelId: string;
}): { publisher: string; modelSlug: string } {
  const explicitPub = (input.publisher ?? '').trim().toLowerCase();
  const resource = (input.resourceName ?? '').trim();
  const resourceMatch = /^publishers\/([^/]+)\/models\/([^/@]+)/i.exec(resource);
  if (resourceMatch) {
    return {
      publisher: explicitPub || resourceMatch[1].toLowerCase(),
      modelSlug: resourceMatch[2],
    };
  }

  const upstream = (input.upstreamModelId ?? '').trim();
  if (upstream) {
    const stripped = upstream.replace(/^vertex_ai\//i, '').replace(/^publishers\//i, '');
    const pubModelMatch = /^([^/]+)\/models\/([^/@]+)/i.exec(stripped);
    if (pubModelMatch) {
      return {
        publisher: explicitPub || pubModelMatch[1].toLowerCase(),
        modelSlug: pubModelMatch[2],
      };
    }
    const parts = stripped.split('/').filter(Boolean);
    if (parts.length >= 2) {
      return {
        publisher: explicitPub || parts[0].toLowerCase(),
        modelSlug: parts.slice(1).join('/'),
      };
    }
    if (parts.length === 1) {
      return {
        publisher: explicitPub || inferVertexPublisherSlug(input.provider),
        modelSlug: parts[0],
      };
    }
  }

  return {
    publisher: explicitPub || inferVertexPublisherSlug(input.provider),
    modelSlug: input.modelId.trim(),
  };
}

/**
 * Detects whether a probe error code, detail, or remediation corresponds to a Vertex AI
 * Model Garden enablement prerequisite (data sharing, partner service, or EULA).
 */
export function detectModelGardenEnablementAction(input: {
  errorCode?: string | null;
  detail?: string | null;
  remediation?: string | null;
  publisher?: string | null;
  provider?: string | null;
}): DetectedEnablementAction | null {
  const code = (input.errorCode ?? '').trim().toUpperCase();
  const combined = `${code} ${input.detail ?? ''} ${input.remediation ?? ''}`;
  const lower = combined.toLowerCase();
  const partnerMatch = PARTNER_SERVICE_RE.exec(combined);
  const partnerServiceName = partnerMatch ? partnerMatch[1].toLowerCase() : null;
  const isAnthropic =
    lower.includes('anthropic') ||
    (input.publisher ?? '').toLowerCase() === 'anthropic' ||
    (input.provider ?? '').toLowerCase() === 'anthropic';

  if (
    code === 'VERTEX_DATA_SHARING_REQUIRED' ||
    lower.includes('vertex_data_sharing_required') ||
    lower.includes('data_sharing_enabled_provider') ||
    lower.includes('setpublishermodelconfig') ||
    lower.includes('requires data sharing')
  ) {
    // Vertex AI PublisherModelConfig currently supports ANTHROPIC as the data-sharing provider enum.
    const provider: ModelGardenDataSharingProvider = 'ANTHROPIC';
    return {
      code: 'VERTEX_DATA_SHARING_REQUIRED',
      provider,
      partnerServiceName,
      buttonLabel: isAnthropic
        ? 'Enable Anthropic data sharing and re-test'
        : 'Enable publisher data sharing and re-test',
    };
  }

  if (
    code === 'VERTEX_PARTNER_SERVICE_DISABLED' ||
    lower.includes('vertex_partner_service_disabled') ||
    Boolean(partnerServiceName) ||
    lower.includes('partner service') ||
    lower.includes('service has not been used') ||
    lower.includes('api has not been enabled')
  ) {
    return {
      code: 'VERTEX_PARTNER_SERVICE_DISABLED',
      provider: null,
      partnerServiceName,
      buttonLabel: 'Enable partner service and re-test',
    };
  }

  if (
    code === 'VERTEX_EULA_REQUIRED' ||
    lower.includes('vertex_eula_required') ||
    lower.includes('modelgardeneula') ||
    lower.includes('accept the eula') ||
    lower.includes('eula') ||
    lower.includes('terms of service') ||
    lower.includes('license agreement') ||
    lower.includes('request access')
  ) {
    return {
      code: 'VERTEX_EULA_REQUIRED',
      provider: null,
      partnerServiceName,
      buttonLabel: 'Enable in Vertex AI and re-test',
    };
  }

  if (
    code === 'VERTEX_MODEL_ACCESS_UNAVAILABLE' ||
    lower.includes('vertex_model_access_unavailable') ||
    lower.includes('was not found or your project does not have access') ||
    lower.includes('does not have access to it') ||
    lower.includes('not found or your project does not have access')
  ) {
    return {
      code: 'VERTEX_MODEL_ACCESS_UNAVAILABLE',
      provider: null,
      partnerServiceName,
      buttonLabel: 'Open in Model Garden',
    };
  }

  return null;
}

export function extractModelGardenTargetFromModel(
  model: ModelCatalogEntry,
  detected?: DetectedEnablementAction | null,
  defaultProjectId?: string | null,
): EnableModelGardenTarget | null {
  const backend = model.deploymentBackend ?? 'vertex_model_garden_maas';
  if (backend !== 'vertex_model_garden_maas') return null;

  const { publisher, modelSlug } = parsePublisherAndSlug({
    publisher: model.publisherId,
    provider: model.provider,
    upstreamModelId: model.upstreamModelId,
    modelId: model.modelId,
  });

  return {
    publisher,
    modelSlug,
    displayName: model.displayName,
    provider: model.provider,
    location: model.vertexLocation?.trim() || 'global',
    projectId: model.vertexProject?.trim() || defaultProjectId || null,
    partnerServiceName: detected?.partnerServiceName ?? null,
    requiresDataSharingProvider:
      detected?.provider ?? (publisher === 'anthropic' ? 'ANTHROPIC' : null),
    gcpEnablementStatus:
      detected?.code === 'VERTEX_DATA_SHARING_REQUIRED'
        ? 'needs_data_sharing'
        : detected?.code === 'VERTEX_PARTNER_SERVICE_DISABLED'
          ? 'needs_partner_service'
          : detected?.code === 'VERTEX_EULA_REQUIRED'
            ? 'needs_eula'
            : undefined,
    requiredActionCode: detected?.code ?? null,
    requiredActionMessage: model.lastLiveTestRemediation ?? model.lastLiveTestError ?? null,
  };
}

export function extractModelGardenTargetFromPreset(
  preset: ModelGardenPreset,
  projectId?: string | null,
  action?: {
    code?: ModelGardenEnablementActionCode | null;
    provider?: ModelGardenDataSharingProvider | null;
    partnerServiceName?: string | null;
    consoleEnableUrl?: string | null;
    message?: string | null;
    triedLocations?: string[] | null;
    rawDetail?: string | null;
  } | null,
): EnableModelGardenTarget {
  const { publisher, modelSlug } = parsePublisherAndSlug({
    publisher: preset.publisher,
    provider: preset.provider,
    upstreamModelId: preset.upstreamModelId,
    resourceName: preset.resourceName,
    modelId: preset.modelId,
  });

  return {
    publisher,
    modelSlug,
    displayName: preset.displayName,
    provider: preset.provider,
    location: preset.defaultLocation || preset.supportedLocations?.[0] || 'global',
    projectId: projectId ?? null,
    partnerServiceName: action?.partnerServiceName ?? preset.partnerServiceName ?? null,
    consoleEnableUrl: action?.consoleEnableUrl ?? preset.consoleEnableUrl ?? null,
    requiresDataSharingProvider:
      action?.provider ??
      preset.requiresDataSharingProvider ??
      (action?.code === 'VERTEX_DATA_SHARING_REQUIRED' ? 'ANTHROPIC' : null),
    gcpEnablementStatus:
      action?.code === 'VERTEX_DATA_SHARING_REQUIRED'
        ? 'needs_data_sharing'
        : action?.code === 'VERTEX_PARTNER_SERVICE_DISABLED'
          ? 'needs_partner_service'
          : action?.code === 'VERTEX_EULA_REQUIRED'
            ? 'needs_eula'
            : preset.gcpEnablementStatus,
    requiredActionCode: action?.code ?? null,
    requiredActionMessage: action?.message ?? null,
    triedLocations: action?.triedLocations ?? null,
    rawDetail: action?.rawDetail ?? null,
  };
}

/** Validates that a Model Garden deep-link stays strictly on Google Cloud Console HTTPS. */
export function isSafeGcpConsoleUrl(url: string | null | undefined): boolean {
  const raw = (url ?? '').trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && parsed.hostname === 'console.cloud.google.com';
  } catch {
    return false;
  }
}

export function buildDefaultConsoleModelGardenUrl(
  target: Pick<EnableModelGardenTarget, 'publisher' | 'modelSlug' | 'projectId'>,
): string {
  const projectQs = target.projectId ? `?project=${encodeURIComponent(target.projectId)}` : '';
  return `https://console.cloud.google.com/vertex-ai/publishers/${encodeURIComponent(target.publisher)}/model-garden/${encodeURIComponent(target.modelSlug)}${projectQs}`;
}

export function buildFallbackCliCommand(params: {
  projectId?: string | null;
  publisher: string;
  modelSlug: string;
  location: string;
  partnerServiceName?: string | null;
  enableDataSharing?: boolean;
}): string {
  const project = params.projectId?.trim() || '<PROJECT_ID>';
  const location = params.location?.trim() || 'global';
  if (params.enableDataSharing) {
    const host =
      location === 'global'
        ? 'https://aiplatform.googleapis.com'
        : `https://${location}-aiplatform.googleapis.com`;
    return [
      `curl -X POST \\`,
      `  -H "Authorization: Bearer $(gcloud auth print-access-token)" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  "${host}/v1beta1/projects/${project}/locations/${location}/publishers/${params.publisher}/models/${params.modelSlug}:setPublisherModelConfig?updateMask=data_sharing_enabled_provider" \\`,
      `  -d '{"publisherModelConfig":{"dataSharingEnabledProvider":"ANTHROPIC"}}'`,
    ].join('\n');
  }
  if (params.partnerServiceName) {
    return `gcloud services enable ${params.partnerServiceName} --project=${project}`;
  }
  return `gcloud ai model-garden models list --project=${project} --model-filter=${params.modelSlug}`;
}

export function computeRecommendedEnablementSelections(
  t: EnableModelGardenTarget,
  st: ModelGardenModelStatusResponse | null,
): { acceptEula: boolean; enablePartnerService: boolean; enableDataSharing: boolean } {
  const stStatus = st?.gcpEnablementStatus ?? t.gcpEnablementStatus;
  const partnerSvc = st?.partnerServiceName ?? t.partnerServiceName ?? null;
  const eulaNeeded =
    st?.eulaAccepted === false ||
    t.requiredActionCode === 'VERTEX_EULA_REQUIRED' ||
    stStatus === 'needs_eula';
  // Only auto-select partner service enablement when confirmed disabled or explicitly required by the probe;
  // do NOT auto-select merely because live Service Usage status is unknown/null (e.g. during data-sharing fixes).
  const partnerNeeded =
    Boolean(partnerSvc) &&
    st?.partnerServiceEnabled !== true &&
    (st?.partnerServiceEnabled === false ||
      t.requiredActionCode === 'VERTEX_PARTNER_SERVICE_DISABLED' ||
      stStatus === 'needs_partner_service');
  const dataSharingNeeded =
    st?.dataSharingEnabledProvider?.toUpperCase() !== 'ANTHROPIC' &&
    (t.requiredActionCode === 'VERTEX_DATA_SHARING_REQUIRED' ||
      stStatus === 'needs_data_sharing' ||
      (t.requiredActionCode !== 'VERTEX_MODEL_ACCESS_UNAVAILABLE' &&
        t.requiresDataSharingProvider === 'ANTHROPIC'));
  return {
    acceptEula: eulaNeeded,
    enablePartnerService: partnerNeeded,
    enableDataSharing: dataSharingNeeded,
  };
}

export function evaluateEnablementSubmitState(input: {
  canEnableInApp: boolean;
  acceptEula: boolean;
  enablePartnerService: boolean;
  enableDataSharing: boolean;
  confirmDataSharingConsent: boolean;
  submitting: boolean;
  resultStatus?: EnableModelGardenStatus | null;
  effectiveEnablementStatus?: ModelGardenEnablementStatus;
  requiredActionCode?: ModelGardenEnablementActionCode | null;
}): EnablementSubmitState {
  const selectedStepCount =
    Number(input.acceptEula) + Number(input.enablePartnerService) + Number(input.enableDataSharing);
  const requiresConsent = input.enableDataSharing;
  const consentSatisfied = !requiresConsent || input.confirmDataSharingConsent;
  const canSubmit =
    input.canEnableInApp && !input.submitting && selectedStepCount > 0 && consentSatisfied;
  const alreadyEnabled =
    input.effectiveEnablementStatus === 'enabled' || input.effectiveEnablementStatus === 'ready_1p';
  const needsManualFallback = selectedStepCount === 0 && !alreadyEnabled;
  const accessUnavailable = input.requiredActionCode === 'VERTEX_MODEL_ACCESS_UNAVAILABLE';
  const showConsoleFallback =
    !input.canEnableInApp ||
    accessUnavailable ||
    input.resultStatus === 'console_action_required' ||
    input.resultStatus === 'permission_denied' ||
    needsManualFallback;

  return {
    selectedStepCount,
    requiresConsent,
    canSubmit,
    showConsoleFallback,
  };
}

const STEP_LOOK: Record<EnableModelGardenStep['status'], { tone: Tone; label: string }> = {
  pass: { tone: 'good', label: 'Done' },
  warn: { tone: 'warn', label: 'Action needed' },
  fail: { tone: 'bad', label: 'Failed' },
  skipped: { tone: 'plain', label: 'Skipped' },
};

function statusBadgeFor(status: ModelGardenEnablementStatus | undefined): {
  label: string;
  tone: Tone;
} {
  switch (status) {
    case 'ready_1p':
      return { label: 'Ready (1P Google)', tone: 'blue' };
    case 'enabled':
      return { label: 'API enabled', tone: 'blue' };
    case 'needs_data_sharing':
      return { label: 'Needs data sharing', tone: 'warn' };
    case 'needs_eula':
      return { label: 'Needs EULA', tone: 'warn' };
    case 'needs_partner_service':
      return { label: 'Needs partner service', tone: 'warn' };
    default:
      return { label: 'Status unknown', tone: 'plain' };
  }
}

export function EnableModelGardenDialog({
  open,
  target,
  onClose,
  onEnabled,
  afterEnabledActionLabel,
  onAfterEnabledAction,
}: EnableModelGardenDialogProps) {
  const { capabilities } = useSession();
  const { pushToast } = useToast();

  const [loadingStatus, setLoadingStatus] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [liveStatus, setLiveStatus] = useState<ModelGardenModelStatusResponse | null>(null);

  const [acceptEula, setAcceptEula] = useState(false);
  const [enablePartnerService, setEnablePartnerService] = useState(false);
  const [enableDataSharing, setEnableDataSharing] = useState(false);
  const [confirmDataSharingConsent, setConfirmDataSharingConsent] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [result, setResult] = useState<EnableModelGardenModelResponse | null>(null);
  const [copiedCli, setCopiedCli] = useState(false);
  const [runningFollowUp, setRunningFollowUp] = useState(false);
  const statusAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      statusAbortRef.current?.abort();
    };
  }, []);

  const effectiveProjectId =
    liveStatus?.projectId ?? target?.projectId ?? capabilities.gcpProjectId ?? null;
  const effectiveLocation = liveStatus?.location ?? target?.location ?? 'global';
  const effectivePartnerService =
    liveStatus?.partnerServiceName ?? target?.partnerServiceName ?? null;
  const effectiveEnablementStatus = liveStatus?.gcpEnablementStatus ?? target?.gcpEnablementStatus;

  const needsDataSharingOption = useMemo(() => {
    if (!target) return false;
    if (liveStatus?.dataSharingEnabledProvider?.toUpperCase() === 'ANTHROPIC') return false;
    return (
      target.requiresDataSharingProvider === 'ANTHROPIC' ||
      target.requiredActionCode === 'VERTEX_DATA_SHARING_REQUIRED' ||
      effectiveEnablementStatus === 'needs_data_sharing' ||
      target.publisher.toLowerCase() === 'anthropic'
    );
  }, [target, liveStatus, effectiveEnablementStatus]);

  const showPartnerServiceOption = useMemo(() => {
    if (!effectivePartnerService) return false;
    return liveStatus?.partnerServiceEnabled !== true;
  }, [effectivePartnerService, liveStatus]);

  const showEulaOption = useMemo(() => {
    if (!target) return false;
    if (liveStatus?.eulaAccepted === true) return false;
    if (target.publisher.toLowerCase() === 'google') return false;
    return (
      liveStatus?.eulaAccepted === false ||
      target.requiredActionCode === 'VERTEX_EULA_REQUIRED' ||
      effectiveEnablementStatus === 'needs_eula' ||
      Boolean(effectivePartnerService) ||
      needsDataSharingOption
    );
  }, [target, liveStatus, effectiveEnablementStatus, effectivePartnerService, needsDataSharingOption]);

  const canEnableInApp =
    capabilities.canEnableModelGardenModels !== false && liveStatus?.canEnableInApp !== false;

  const applyRecommendedSelections = useCallback(
    (t: EnableModelGardenTarget, st: ModelGardenModelStatusResponse | null) => {
      const next = computeRecommendedEnablementSelections(t, st);
      setAcceptEula(next.acceptEula);
      setEnablePartnerService(next.enablePartnerService);
      setEnableDataSharing(next.enableDataSharing);
      setConfirmDataSharingConsent(false);
    },
    [],
  );

  const loadStatus = useCallback(
    async (t: EnableModelGardenTarget) => {
      statusAbortRef.current?.abort();
      const ctrl = new AbortController();
      statusAbortRef.current = ctrl;
      setLoadingStatus(true);
      setStatusError(null);
      try {
        const res = await getModelGardenStatus(
          {
            publisher: t.publisher,
            modelSlug: t.modelSlug,
            location: t.location || 'global',
            projectId: t.projectId || undefined,
            partnerServiceName: t.partnerServiceName || undefined,
          },
          { signal: ctrl.signal },
        );
        if (!mountedRef.current || ctrl.signal.aborted) return;
        setLiveStatus(res);
        applyRecommendedSelections(t, res);
      } catch (err) {
        if (!mountedRef.current || ctrl.signal.aborted) return;
        setStatusError(
          err instanceof Error
            ? err.message
            : 'Could not read live Model Garden enablement status from Google Cloud.',
        );
        applyRecommendedSelections(t, null);
      } finally {
        if (mountedRef.current && !ctrl.signal.aborted) {
          setLoadingStatus(false);
        }
      }
    },
    [applyRecommendedSelections],
  );

  useEffect(() => {
    if (!open || !target) {
      statusAbortRef.current?.abort();
      setLiveStatus(null);
      setStatusError(null);
      setResult(null);
      setSubmitError(null);
      setCopiedCli(false);
      setRunningFollowUp(false);
      return;
    }
    setResult(null);
    setSubmitError(null);
    setCopiedCli(false);
    applyRecommendedSelections(target, null);
    void loadStatus(target);
    return () => {
      statusAbortRef.current?.abort();
    };
  }, [open, target, applyRecommendedSelections, loadStatus]);

  const submitState = evaluateEnablementSubmitState({
    canEnableInApp,
    acceptEula,
    enablePartnerService,
    enableDataSharing,
    confirmDataSharingConsent,
    submitting,
    resultStatus: result?.status ?? null,
    effectiveEnablementStatus,
    requiredActionCode: target?.requiredActionCode ?? null,
  });

  if (!open || !target) return null;

  const isAccessUnavailable = target.requiredActionCode === 'VERTEX_MODEL_ACCESS_UNAVAILABLE';
  const triedLocations = (target.triedLocations ?? []).filter((loc) => Boolean(loc && loc.trim()));
  const regionSummary = triedLocations.length > 0 ? triedLocations.join(', ') : effectiveLocation;
  const publisherLabel = formatProviderLabel(target.provider ?? target.publisher);

  const succeeded = Boolean(
    result?.ok && (result.status === 'enabled' || result.status === 'already_enabled'),
  );
  const statusBadge = statusBadgeFor(effectiveEnablementStatus);

  const candidateConsoleUrl =
    result?.consoleEnableUrl ?? liveStatus?.consoleEnableUrl ?? target.consoleEnableUrl;
  const safeConsoleUrl = isSafeGcpConsoleUrl(candidateConsoleUrl)
    ? candidateConsoleUrl!
    : buildDefaultConsoleModelGardenUrl({
        publisher: target.publisher,
        modelSlug: target.modelSlug,
        projectId: effectiveProjectId,
      });

  const cliCommand =
    result?.cliCommand ??
    liveStatus?.cliCommand ??
    buildFallbackCliCommand({
      projectId: effectiveProjectId,
      publisher: target.publisher,
      modelSlug: target.modelSlug,
      location: effectiveLocation,
      partnerServiceName: effectivePartnerService,
      enableDataSharing,
    });

  async function handleEnable() {
    if (!target || !submitState.canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await enableModelGardenModel({
        publisher: target.publisher,
        modelSlug: target.modelSlug,
        location: effectiveLocation,
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        ...(effectivePartnerService ? { partnerServiceName: effectivePartnerService } : {}),
        acceptEula,
        enablePartnerService,
        enableDataSharingProvider: enableDataSharing ? 'ANTHROPIC' : null,
        confirmDataSharingConsent: enableDataSharing ? confirmDataSharingConsent : false,
      });
      setResult(res);
      if (res.ok && (res.status === 'enabled' || res.status === 'already_enabled')) {
        pushToast({
          variant: 'success',
          title: `${target.displayName ?? target.modelSlug} enabled in Vertex AI`,
          description: res.message,
        });
        void loadStatus(target);
        await onEnabled?.(res);
      } else if (res.status === 'console_action_required' || res.status === 'permission_denied') {
        pushToast({
          variant: 'warning',
          title: 'Finish enablement in Google Cloud Console',
          description: res.message,
        });
      } else {
        pushToast({
          variant: 'error',
          title: 'Vertex AI enablement did not complete',
          description: res.message,
        });
      }
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : 'Could not submit Vertex AI enablement request.',
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCopyCli() {
    try {
      await navigator.clipboard.writeText(cliCommand);
      setCopiedCli(true);
      window.setTimeout(() => setCopiedCli(false), 2000);
    } catch {
      pushToast({
        variant: 'info',
        title: 'Select and copy the command manually',
      });
    }
  }

  async function handleFollowUp() {
    if (!onAfterEnabledAction) return;
    setRunningFollowUp(true);
    try {
      await onAfterEnabledAction();
    } finally {
      setRunningFollowUp(false);
    }
  }

  return (
    <Dialog
      title={`Enable ${target.displayName ?? target.modelSlug} in Vertex AI`}
      icon={ShieldCheck}
      tone={succeeded ? 'good' : 'blue'}
      size="lg"
      busy={submitting || runningFollowUp}
      onClose={onClose}
      testId="enable-model-garden-dialog"
      closeTestId="enable-model-garden-close"
      footer={
        <>
          <button
            type="button"
            disabled={submitting || runningFollowUp}
            onClick={onClose}
            className="ledger-btn-secondary"
          >
            {succeeded ? 'Done' : 'Cancel'}
          </button>
          {succeeded && afterEnabledActionLabel && onAfterEnabledAction ? (
            <button
              type="button"
              data-testid="btn-after-enable-activate"
              disabled={runningFollowUp}
              aria-busy={runningFollowUp}
              onClick={() => void handleFollowUp()}
              className="ledger-btn-primary"
            >
              <Sparkles className="size-3.5" aria-hidden="true" />
              {runningFollowUp ? 'Testing and activating…' : afterEnabledActionLabel}
            </button>
          ) : isAccessUnavailable && !submitState.canSubmit ? (
            <>
              {onAfterEnabledAction ? (
                <button
                  type="button"
                  data-testid="btn-recheck-model-garden"
                  disabled={runningFollowUp}
                  aria-busy={runningFollowUp}
                  onClick={() => void handleFollowUp()}
                  className="ledger-btn-secondary"
                >
                  <RefreshCw
                    className={cn('size-3.5', runningFollowUp && 'animate-spin')}
                    aria-hidden="true"
                  />
                  {runningFollowUp ? 'Re-checking…' : 'Re-check access'}
                </button>
              ) : null}
              <a
                href={safeConsoleUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="btn-open-model-garden-primary"
                className="ledger-btn-primary"
              >
                Open in Model Garden ↗
              </a>
            </>
          ) : (
            <button
              type="button"
              data-testid="btn-submit-enable-model-garden"
              disabled={!submitState.canSubmit}
              aria-busy={submitting}
              onClick={() => void handleEnable()}
              className="ledger-btn-primary"
            >
              {submitting ? 'Enabling in Vertex AI…' : 'Enable in Vertex AI'}
            </button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-paper p-3.5">
          <VendorMark provider={target.provider ?? target.publisher} size={38} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-body font-semibold text-secondary-ink">
                {target.displayName ?? target.modelSlug}
              </p>
              <Chip tone={statusBadge.tone}>{statusBadge.label}</Chip>
            </div>
            <p className="mt-0.5 truncate font-code text-caption text-muted">
              publishers/{target.publisher}/models/{target.modelSlug}
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <Chip tone="plain" className="font-mono-tabular">
                {effectiveLocation}
              </Chip>
              {effectiveProjectId ? (
                <Chip tone="plain" className="font-mono-tabular">
                  {effectiveProjectId}
                </Chip>
              ) : null}
              <Chip tone="plain">{formatProviderLabel(target.provider ?? target.publisher)}</Chip>
            </div>
          </div>
          <button
            type="button"
            disabled={loadingStatus || submitting}
            onClick={() => void loadStatus(target)}
            aria-label="Refresh Google Cloud status"
            className="ledger-btn-secondary ledger-btn-sm shrink-0"
          >
            <RefreshCw
              className={cn('size-3.5', loadingStatus && 'animate-spin')}
              aria-hidden="true"
            />
            {loadingStatus ? 'Checking…' : 'Refresh'}
          </button>
        </div>

        {isAccessUnavailable && !result ? (
          <Callout
            tone="warn"
            testId="enable-mg-access-unavailable-callout"
            title="Model access is not active in this project yet"
          >
            <p>
              Vertex AI reported that {effectiveProjectId ?? 'this Google Cloud project'} does not
              have access to {target.displayName ?? target.modelSlug} yet in {regionSummary}. Open
              Model Garden in Google Cloud Console to complete access approval, then re-check.
            </p>
            {triedLocations.length > 0 ? (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <span className="text-caption font-medium text-mid">Tried regions:</span>
                {triedLocations.map((loc) => (
                  <Chip key={loc} tone="plain" className="font-mono-tabular">
                    {loc}
                  </Chip>
                ))}
              </div>
            ) : null}
          </Callout>
        ) : target.requiredActionMessage && !result ? (
          <Callout tone="warn" title="Prerequisite detected during live test">
            <p>{target.requiredActionMessage}</p>
          </Callout>
        ) : null}

        {loadingStatus && !liveStatus ? (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <Skeleton className="h-[62px] rounded-xl" />
            <Skeleton className="h-[62px] rounded-xl" />
            <Skeleton className="h-[62px] rounded-xl" />
          </div>
        ) : (
          <div
            data-testid="enable-mg-live-status"
            className="grid grid-cols-1 gap-2 sm:grid-cols-3"
          >
            <div className="rounded-xl border border-line bg-card p-3">
              <p className="text-caption text-muted">Model Garden EULA</p>
              <div className="mt-1">
                {liveStatus?.eulaAccepted === true ? (
                  <Chip tone="good" icon={CheckCircle2}>
                    Accepted
                  </Chip>
                ) : liveStatus?.eulaAccepted === false ? (
                  <Chip tone="warn" icon={FileText}>
                    Needs acceptance
                  </Chip>
                ) : (
                  <Chip tone="plain">Not required</Chip>
                )}
              </div>
            </div>
            <div className="rounded-xl border border-line bg-card p-3">
              <p className="text-caption text-muted">Partner service</p>
              <div className="mt-1">
                {effectivePartnerService ? (
                  liveStatus?.partnerServiceEnabled === true ? (
                    <Chip tone="good" icon={CheckCircle2}>
                      Enabled
                    </Chip>
                  ) : liveStatus?.partnerServiceEnabled === false ? (
                    <Chip tone="warn" icon={AlertTriangle}>
                      Disabled
                    </Chip>
                  ) : (
                    <Chip tone="plain">Unknown</Chip>
                  )
                ) : (
                  <Chip tone="plain">Not required</Chip>
                )}
              </div>
              {effectivePartnerService ? (
                <p
                  className="mt-1 truncate font-code text-caption text-muted"
                  title={effectivePartnerService}
                >
                  {effectivePartnerService}
                </p>
              ) : null}
            </div>
            <div className="rounded-xl border border-line bg-card p-3">
              <p className="text-caption text-muted">Data sharing config</p>
              <div className="mt-1">
                {liveStatus?.dataSharingEnabledProvider ? (
                  <Chip tone="good" icon={CheckCircle2}>
                    Enabled
                  </Chip>
                ) : needsDataSharingOption ? (
                  <Chip tone="warn" icon={ShieldAlert}>
                    Required
                  </Chip>
                ) : (
                  <Chip tone="plain">Not required</Chip>
                )}
              </div>
              {liveStatus?.dataSharingEnabledProvider ? (
                <p className="mt-1 truncate font-code text-caption text-muted">
                  {liveStatus.dataSharingEnabledProvider}
                </p>
              ) : needsDataSharingOption ? (
                <p className="mt-1 truncate font-code text-caption text-muted">{publisherLabel}</p>
              ) : null}
            </div>
          </div>
        )}

        {statusError ? (
          <Callout tone="warn" title="Could not read full live status">
            <p>{statusError}</p>
          </Callout>
        ) : null}

        {!succeeded ? (
          <div className="space-y-2.5 rounded-xl border border-line bg-card p-4">
            <p className="text-small font-semibold text-secondary-ink">
              Vertex AI enablement actions
            </p>

            {showEulaOption ? (
              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-paper/70 px-3 py-2.5 text-small text-ink">
                <input
                  type="checkbox"
                  data-testid="enable-mg-checkbox-eula"
                  checked={acceptEula}
                  disabled={!canEnableInApp || submitting}
                  onChange={(e) => setAcceptEula(e.target.checked)}
                  className="mt-0.5 size-4 shrink-0 accent-plot"
                />
                <span className="min-w-0">
                  <span className="block font-semibold text-ink">Accept Model Garden EULA</span>
                  <span className="block text-caption text-mid">
                    Records project-level EULA acceptance for publishers/{target.publisher}/models/
                    {target.modelSlug}.
                  </span>
                </span>
              </label>
            ) : null}

            {showPartnerServiceOption && effectivePartnerService ? (
              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-paper/70 px-3 py-2.5 text-small text-ink">
                <input
                  type="checkbox"
                  data-testid="enable-mg-checkbox-partner-service"
                  checked={enablePartnerService}
                  disabled={!canEnableInApp || submitting}
                  onChange={(e) => setEnablePartnerService(e.target.checked)}
                  className="mt-0.5 size-4 shrink-0 accent-plot"
                />
                <span className="min-w-0">
                  <span className="block font-semibold text-ink">Enable partner cloud service</span>
                  <span className="block break-all font-code text-caption text-mid">
                    {effectivePartnerService}
                  </span>
                </span>
              </label>
            ) : null}

            {needsDataSharingOption ? (
              <div className="space-y-2.5 rounded-lg border border-line bg-paper/70 p-3">
                <label className="flex cursor-pointer items-start gap-2.5 text-small text-ink">
                  <input
                    type="checkbox"
                    data-testid="enable-mg-checkbox-data-sharing"
                    checked={enableDataSharing}
                    disabled={!canEnableInApp || submitting}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setEnableDataSharing(next);
                      if (!next) setConfirmDataSharingConsent(false);
                    }}
                    className="mt-0.5 size-4 shrink-0 accent-plot"
                  />
                  <span className="min-w-0">
                    <span className="block font-semibold text-ink">
                      Enable publisher data sharing ({publisherLabel})
                    </span>
                    <span className="block text-caption text-mid">
                      Enables Vertex AI publisher data sharing for {publisherLabel} in{' '}
                      {effectiveLocation} while preserving existing logging settings.
                    </span>
                  </span>
                </label>

                {enableDataSharing ? (
                  <label
                    data-testid="enable-mg-consent-callout"
                    className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-status-alert-border bg-warn-soft/60 px-3 py-2.5 text-small text-ink"
                  >
                    <input
                      type="checkbox"
                      data-testid="enable-mg-data-sharing-consent"
                      checked={confirmDataSharingConsent}
                      disabled={!canEnableInApp || submitting}
                      onChange={(e) => setConfirmDataSharingConsent(e.target.checked)}
                      className="mt-0.5 size-4 shrink-0 accent-plot"
                    />
                    <span className="min-w-0">
                      <span className="flex items-center gap-1.5 font-semibold text-warn">
                        <ShieldAlert className="size-4 shrink-0" aria-hidden="true" />
                        Explicit organization consent required
                      </span>
                      <span className="mt-0.5 block text-small text-ink">
                        I confirm our organization approves sharing prompts/responses for this model
                        with {publisherLabel} under Vertex AI Model Garden terms.
                      </span>
                    </span>
                  </label>
                ) : null}
              </div>
            ) : null}

            {!showEulaOption && !showPartnerServiceOption && !needsDataSharingOption ? (
              <p className="text-small text-mid">
                {isAccessUnavailable
                  ? 'The partner service API is already enabled, so no in-app API toggle is pending. Complete the Model Garden access step in Google Cloud Console below, then click Re-check access.'
                  : effectiveEnablementStatus === 'enabled' || effectiveEnablementStatus === 'ready_1p'
                    ? 'No pending Vertex AI enablement steps were detected for this model. You can close this dialog and run Test and activate directly.'
                    : `Automated in-app enablement steps are not available for ${publisherLabel}. Use the Google Cloud Console link or CLI command below to enable this model.`}
              </p>
            ) : null}
          </div>
        ) : null}

        {submitError ? (
          <Callout tone="bad" alert title="Enablement request failed">
            <p>{submitError}</p>
          </Callout>
        ) : null}

        {succeeded && result ? (
          <Callout tone="good" testId="enable-mg-success-callout" title="Enabled in Vertex AI">
            <p>{result.message}</p>
          </Callout>
        ) : null}

        {result && result.steps.length > 0 ? (
          <div className="space-y-2">
            <p className="text-small font-semibold text-secondary-ink">Step-by-step results</p>
            <ul
              data-testid="enable-mg-steps-list"
              className="divide-y divide-line rounded-xl border border-line bg-card"
            >
              {result.steps.map((step) => {
                const look = STEP_LOOK[step.status];
                const StepIcon =
                  step.status === 'pass'
                    ? CheckCircle2
                    : step.status === 'warn'
                      ? AlertTriangle
                      : step.status === 'fail'
                        ? XCircle
                        : MinusCircle;
                return (
                  <li key={step.id} className="flex items-start gap-2.5 px-3.5 py-2.5 text-small">
                    <IconTile icon={StepIcon} tone={look.tone} size="sm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-ink">{step.label}</span>
                        <Chip tone={look.tone}>{look.label}</Chip>
                      </div>
                      <p className="mt-0.5 break-words text-caption text-mid">{step.detail}</p>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}

        {submitState.showConsoleFallback ? (
          <div
            data-testid="enable-mg-console-fallback"
            className="space-y-3 rounded-xl border border-status-alert-border bg-warn-soft/40 p-4"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-small font-semibold text-warn">
                  {!canEnableInApp
                    ? 'In-app Vertex AI enablement is disabled by IAM policy'
                    : result?.status === 'permission_denied'
                      ? 'Additional Google Cloud IAM permission required'
                      : isAccessUnavailable
                        ? 'Request model access in Vertex AI Model Garden'
                        : 'Complete Marketplace or Console approval in Google Cloud'}
                </p>
                <p className="mt-0.5 text-caption text-ink">
                  {result?.message ??
                    (isAccessUnavailable
                      ? `Vertex AI denied access in ${regionSummary}. Open this model in Google Cloud Console to submit the access form, or verify access with the CLI command below.`
                      : 'Enable this model directly in Vertex AI Model Garden or run the command below with a project admin identity.')}
                </p>
              </div>
              <a
                href={safeConsoleUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="link-open-vertex-console"
                className={cn(
                  isAccessUnavailable ? 'ledger-btn-primary' : 'ledger-btn-secondary',
                  'ledger-btn-sm shrink-0',
                )}
              >
                {isAccessUnavailable ? 'Open in Model Garden ↗' : 'Open in Vertex AI Model Garden'}
                {!isAccessUnavailable ? <ExternalLink className="size-3.5" aria-hidden="true" /> : null}
              </a>
            </div>

            {cliCommand ? (
              <div className="rounded-lg border border-line bg-card p-3">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-caption font-medium text-mid">
                    <Terminal className="size-3.5" aria-hidden="true" />
                    CLI command
                  </span>
                  <button
                    type="button"
                    data-testid="btn-copy-enable-cli"
                    onClick={() => void handleCopyCli()}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    {copiedCli ? (
                      <>
                        <Check className="size-3.5 text-good" aria-hidden="true" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="size-3.5" aria-hidden="true" />
                        Copy
                      </>
                    )}
                  </button>
                </div>
                <pre
                  data-testid="enable-mg-cli-command"
                  className="overflow-x-auto font-code text-caption whitespace-pre-wrap text-ink"
                >
                  {cliCommand}
                </pre>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
