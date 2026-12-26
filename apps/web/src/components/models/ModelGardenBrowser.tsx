import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ModelCatalogEntry,
  ModelGardenDiscoveryResponse,
  ModelGardenEnablementStatus,
  ModelGardenLaunchStage,
  ModelGardenPreset,
  ModelProvider,
} from '@agy/shared';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Cloud,
  FileText,
  Radio,
  RefreshCw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import {
  discoverModelGarden,
  getModels,
  quickActivateModelGardenModel,
} from '../../api/client';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import {
  formatModelRate,
  formatProviderLabel,
  formatRelativeTime,
  pluralize,
} from '../../utils/format';
import { ModelVendorIcon } from '../icons/BrandIcons';
import { useToast } from '../ToastProvider';
import { Callout } from '../ui/Callout';
import { Chip, IconTile } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { VendorMark } from '../ui/Face';
import { LoadError, Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import type { Tone } from '../ui/tones';
import {
  EnableModelGardenDialog,
  detectModelGardenEnablementAction,
  extractModelGardenTargetFromPreset,
  isSafeGcpConsoleUrl,
  parsePublisherAndSlug,
  type EnableModelGardenTarget,
} from './EnableModelGardenDialog';
import { ModelOnboardingWizard, type ModelWizardTeamOption } from './ModelOnboardingWizard';

export type GardenStatusFilter = 'all' | 'active' | 'ready' | 'needs_enablement';

export interface PublisherFilterOption {
  key: string;
  label: string;
  provider: ModelProvider | string;
  count: number;
}

const PAGE_SIZE = 25;
const PREVIEW_STAGES: ReadonlySet<ModelGardenLaunchStage> = new Set([
  'PUBLIC_PREVIEW',
  'PRIVATE_PREVIEW',
  'EXPERIMENTAL',
]);

export function publisherKeyOfPreset(preset: ModelGardenPreset): string {
  const pub = (preset.publisher ?? '').trim().toLowerCase();
  if (pub) return pub;
  return preset.provider.toLowerCase();
}

export function isPresetActiveInCatalog(
  preset: ModelGardenPreset,
  catalogByKey: ReadonlyMap<string, ModelCatalogEntry>,
): ModelCatalogEntry | null {
  const direct = catalogByKey.get(preset.modelId.toLowerCase());
  if (direct && direct.enabled && (direct.lifecycleStatus ?? 'active') !== 'draft') {
    return direct;
  }
  const upstream = preset.upstreamModelId.trim().toLowerCase();
  if (upstream) {
    const byUpstream = catalogByKey.get(upstream);
    if (byUpstream && byUpstream.enabled && (byUpstream.lifecycleStatus ?? 'active') !== 'draft') {
      return byUpstream;
    }
  }
  return null;
}

export function indexCatalogModels(
  models: readonly ModelCatalogEntry[],
): Map<string, ModelCatalogEntry> {
  const map = new Map<string, ModelCatalogEntry>();
  for (const m of models) {
    map.set(m.modelId.toLowerCase(), m);
    if (m.upstreamModelId?.trim()) {
      map.set(m.upstreamModelId.trim().toLowerCase(), m);
    }
  }
  return map;
}

export function needsGcpEnablement(status?: ModelGardenEnablementStatus): boolean {
  return (
    status === 'needs_data_sharing' ||
    status === 'needs_eula' ||
    status === 'needs_partner_service'
  );
}

/** Dynamically derives publisher filter pills from discovered presets (zero hardcoded publisher list). */
export function buildDynamicPublisherFilters(
  presets: readonly ModelGardenPreset[],
): PublisherFilterOption[] {
  const buckets = new Map<string, PublisherFilterOption>();
  for (const preset of presets) {
    const key = publisherKeyOfPreset(preset);
    const existing = buckets.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      const label =
        preset.provider !== 'vertex_partner'
          ? formatProviderLabel(preset.provider)
          : formatProviderLabel(key);
      buckets.set(key, {
        key,
        label,
        provider: preset.provider !== 'vertex_partner' ? preset.provider : key,
        count: 1,
      });
    }
  }
  return [...buckets.values()].sort((a, b) => {
    if (a.key === 'google' && b.key !== 'google') return -1;
    if (b.key === 'google' && a.key !== 'google') return 1;
    return b.count - a.count || a.label.localeCompare(b.label);
  });
}

export function filterGardenPresets(
  presets: readonly ModelGardenPreset[],
  catalogByKey: ReadonlyMap<string, ModelCatalogEntry>,
  filters: {
    search: string;
    publisher: string;
    status: GardenStatusFilter;
    region: string;
    showPreview: boolean;
  },
): ModelGardenPreset[] {
  const q = filters.search.trim().toLowerCase();
  return presets.filter((preset) => {
    if (!filters.showPreview && preset.launchStage && PREVIEW_STAGES.has(preset.launchStage)) {
      return false;
    }
    if (filters.publisher !== 'all' && publisherKeyOfPreset(preset) !== filters.publisher) {
      return false;
    }
    const locations =
      preset.supportedLocations && preset.supportedLocations.length > 0
        ? preset.supportedLocations
        : [preset.defaultLocation || 'global'];
    if (filters.region !== 'all' && !locations.includes(filters.region)) {
      return false;
    }
    const activeEntry = isPresetActiveInCatalog(preset, catalogByKey);
    if (filters.status === 'active' && !activeEntry) return false;
    if (filters.status === 'ready') {
      if (activeEntry || needsGcpEnablement(preset.gcpEnablementStatus)) return false;
    }
    if (filters.status === 'needs_enablement') {
      if (activeEntry || !needsGcpEnablement(preset.gcpEnablementStatus)) return false;
    }
    if (q) {
      const { publisher, modelSlug } = parsePublisherAndSlug({
        publisher: preset.publisher,
        provider: preset.provider,
        upstreamModelId: preset.upstreamModelId,
        resourceName: preset.resourceName,
        modelId: preset.modelId,
      });
      const haystack = [
        preset.displayName,
        preset.modelId,
        modelSlug,
        publisher,
        formatProviderLabel(preset.provider),
        formatProviderLabel(publisher),
        preset.upstreamModelId,
        ...locations,
      ];
      if (!haystack.some((s) => s.toLowerCase().includes(q))) return false;
    }
    return true;
  });
}

function launchStageChip(stage?: ModelGardenLaunchStage): { label: string; tone: Tone } | null {
  switch (stage) {
    case 'GA':
      return { label: 'GA', tone: 'good' };
    case 'PUBLIC_PREVIEW':
      return { label: 'Preview', tone: 'blue' };
    case 'PRIVATE_PREVIEW':
      return { label: 'Private preview', tone: 'warn' };
    case 'EXPERIMENTAL':
      return { label: 'Experimental', tone: 'warn' };
    default:
      return null;
  }
}

function pricingSourceLabel(source?: ModelGardenPreset['pricingSource']): string {
  switch (source) {
    case 'litellm_live':
      return 'Live';
    case 'catalog_override':
      return 'Catalog';
    default:
      return 'Est.';
  }
}

export function gcpStatusBadge(status?: ModelGardenEnablementStatus): {
  label: string;
  tone: Tone;
  icon: typeof CheckCircle2;
  title?: string;
} {
  switch (status) {
    case 'ready_1p':
      return { label: 'Ready (1P Google)', tone: 'blue', icon: Sparkles };
    case 'enabled':
      return {
        label: 'API enabled',
        tone: 'blue',
        icon: CheckCircle2,
        title:
          'Google Cloud partner service is enabled. Run Test and activate to confirm project access.',
      };
    case 'needs_data_sharing':
      return { label: 'Needs data sharing', tone: 'warn', icon: ShieldAlert };
    case 'needs_eula':
      return { label: 'Needs EULA', tone: 'warn', icon: FileText };
    case 'needs_partner_service':
      return { label: 'Needs GCP enablement', tone: 'warn', icon: AlertTriangle };
    default:
      return { label: 'Check on activate', tone: 'plain', icon: Cloud };
  }
}

export interface SanitizedProbeError {
  summary: string;
  rawDetail: string | null;
}

const RAW_ERROR_NOISE_RE =
  /\b(?:Vertex_aiException|litellm\.\w+Error)\b|b'\[|b"\[|b'\{|b"\{|\{\s*"error"\s*:/i;
const INTERNAL_CODE_PREFIX_RE =
  /^(?:VERTEX_[A-Z0-9_]+|MODEL_[A-Z0-9_]+|AUTH_[A-Z0-9_]+|GATEWAY_[A-Z0-9_]+)\s*:\s*/;

/** Strips raw Vertex/LiteLLM byte dumps and returns a short plain-English summary plus optional raw detail. */
export function sanitizeProbeErrorDetail(
  raw: string | null | undefined,
  modelName?: string,
  explicitRawDetail?: string | null,
): SanitizedProbeError {
  const original = (raw ?? '').trim();
  const explicitRaw = (explicitRawDetail ?? '').trim() || null;
  if (!original) {
    return {
      summary: 'The live gateway check did not pass for this model.',
      rawDetail: explicitRaw,
    };
  }

  const hasNoise = RAW_ERROR_NOISE_RE.test(original);
  const lower = original.toLowerCase();
  const subject = modelName ? modelName : 'this model';

  if (
    lower.includes('was not found or your project does not have access') ||
    lower.includes('does not have access to it') ||
    lower.includes('vertex_model_access_unavailable')
  ) {
    return {
      summary: hasNoise
        ? `Vertex AI reported this project does not have access to ${subject} yet. Open Model Garden to request or confirm access.`
        : original.replace(INTERNAL_CODE_PREFIX_RE, '').trim(),
      rawDetail: explicitRaw ?? (hasNoise || original.length > 160 ? original : null),
    };
  }

  if (hasNoise) {
    // Extract embedded JSON error message if present in Python byte-string dumps.
    const msgMatch = /"message"\s*:\s*"((?:[^"\\]|\\.)*)/i.exec(original);
    let extracted = msgMatch
      ? msgMatch[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/\s+/g, ' ').trim()
      : '';
    // Strip trailing truncated docs URLs (e.g. "Please ensure you have followed ... https://docs.clo").
    extracted = extracted
      .replace(/\s*Please ensure you have followed the instructions at\s+https?:\/\/\S*$/i, '')
      .replace(/\s*https?:\/\/\S*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (extracted) {
      if (!/[.!?]$/.test(extracted)) extracted = `${extracted}.`;
      return {
        summary: extracted,
        rawDetail: explicitRaw ?? original,
      };
    }

    if (lower.includes('404') || lower.includes('not_found') || lower.includes('not found')) {
      return {
        summary: `Vertex AI could not find ${subject} or this project does not have access to it yet.`,
        rawDetail: explicitRaw ?? original,
      };
    }
    if (lower.includes('403') || lower.includes('permission_denied') || lower.includes('permission denied')) {
      return {
        summary: `Google Cloud denied access to ${subject}. Check Model Garden enablement and project permissions.`,
        rawDetail: explicitRaw ?? original,
      };
    }
    return {
      summary: `Vertex AI returned an error while checking ${subject}. Inspect technical details below or customize settings.`,
      rawDetail: explicitRaw ?? original,
    };
  }

  const cleaned = original
    .replace(INTERNAL_CODE_PREFIX_RE, '')
    .replace(/\s*https?:\/\/\S*$/i, '')
    .trim();
  const finalSummary = cleaned || 'The live gateway check did not pass for this model.';
  return {
    summary: finalSummary,
    rawDetail: explicitRaw ?? (original.length > 180 ? original : null),
  };
}

/** Keeps toast descriptions to a single concise human sentence (never raw JSON bytes). */
export function summarizeProbeToast(summary: string): string {
  const clean = summary
    .replace(/b'[\s\S]*/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return 'Review the details below or open Model Garden.';
  const firstSentenceMatch = /^(.+?[.!?])(?:\s|$)/.exec(clean);
  const sentence = firstSentenceMatch ? firstSentenceMatch[1].trim() : clean;
  if (sentence.length <= 140) return sentence;
  return `${sentence.slice(0, 137).trimEnd()}…`;
}

export interface ProbeErrorBannerState {
  modelName: string;
  summary: string;
  remediation?: string | null;
  triedLocations?: string[];
  rawDetail?: string | null;
  consoleEnableUrl?: string | null;
  canEnableInVertex?: boolean;
  preset: ModelGardenPreset;
}

/** Structured, actionable probe failure banner for Model Garden MaaS activation attempts. */
export function ModelGardenProbeErrorBanner({
  banner,
  onOpenEnableDialog,
  onCustomize,
  onDismiss,
}: {
  banner: ProbeErrorBannerState;
  onOpenEnableDialog: () => void;
  onCustomize: () => void;
  onDismiss: () => void;
}) {
  const candidateConsoleUrl = banner.consoleEnableUrl ?? banner.preset.consoleEnableUrl ?? null;
  const safeConsoleUrl = isSafeGcpConsoleUrl(candidateConsoleUrl) ? candidateConsoleUrl! : null;
  const triedLocations = (banner.triedLocations ?? []).filter((loc) => Boolean(loc && loc.trim()));

  return (
    <Callout
      tone="bad"
      alert
      testId="garden-probe-error-banner"
      title={`${banner.modelName} could not be activated`}
      action={
        <button
          type="button"
          aria-label="Dismiss error"
          onClick={onDismiss}
          className="shrink-0 rounded p-1 text-mid hover:text-ink"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      }
    >
      <p>{banner.summary}</p>
      {triedLocations.length > 0 ? (
        <p data-testid="garden-probe-tried-regions" className="mt-1 font-mono-tabular text-caption text-mid">
          Tried {triedLocations.join(', ')}
        </p>
      ) : null}
      {banner.remediation && banner.remediation !== banner.summary ? (
        <p className="mt-1 text-caption text-ink">
          <span className="font-semibold">Next step: </span>
          {banner.remediation}
        </p>
      ) : null}

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {safeConsoleUrl ? (
          <a
            href={safeConsoleUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="btn-banner-open-model-garden"
            className="ledger-btn-primary ledger-btn-sm"
          >
            Open in Model Garden ↗
          </a>
        ) : null}
        {banner.canEnableInVertex ? (
          <button
            type="button"
            data-testid="btn-banner-enable-vertex"
            onClick={onOpenEnableDialog}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            Enable in Vertex AI
          </button>
        ) : null}
        <button
          type="button"
          data-testid="btn-banner-customize"
          onClick={onCustomize}
          className="ledger-btn-secondary ledger-btn-sm"
        >
          <SlidersHorizontal className="size-3.5" aria-hidden="true" />
          Customize…
        </button>
      </div>

      {banner.rawDetail ? (
        <details
          data-testid="garden-probe-technical-details"
          className="mt-2.5 rounded-lg border border-status-blocked-border/60 bg-card/80 px-3 py-1.5 text-caption text-mid"
        >
          <summary className="cursor-pointer font-medium text-ink select-none">
            Technical details
          </summary>
          <pre className="mt-1.5 max-h-40 overflow-auto font-code text-caption break-words whitespace-pre-wrap text-mid">
            {banner.rawDetail}
          </pre>
        </details>
      ) : null}
    </Callout>
  );
}

/** Live Vertex AI Model Garden MaaS catalog browser with 1-click enablement and activation. */
export function ModelGardenBrowser() {
  const { navigate } = useRoute();
  const { can, capabilities, tree } = useSession();
  const { pushToast } = useToast();
  const canManage = can.canManageModelsAndVault;

  const [discovery, setDiscovery] = useState<ModelGardenDiscoveryResponse | null>(null);
  const [catalogModels, setCatalogModels] = useState<ModelCatalogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastFetchedAt, setLastFetchedAt] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [publisher, setPublisher] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<GardenStatusFilter>('all');
  const [regionFilter, setRegionFilter] = useState<string>('all');
  const [showPreview, setShowPreview] = useState(true);
  const [page, setPage] = useState(1);

  const [activatingId, setActivatingId] = useState<string | null>(null);
  const [probeErrorBanner, setProbeErrorBanner] = useState<ProbeErrorBannerState | null>(null);
  const [enableTarget, setEnableTarget] = useState<{
    target: EnableModelGardenTarget;
    preset: ModelGardenPreset;
  } | null>(null);
  const [customizePreset, setCustomizePreset] = useState<ModelGardenPreset | null>(null);

  const teams = useMemo<ModelWizardTeamOption[]>(
    () =>
      (tree?.organizations ?? []).flatMap((org) =>
        org.businessUnits.flatMap((bu) =>
          bu.teams.map((t) => ({
            teamId: t.teamId,
            name: t.name,
            buId: bu.buId,
            buName: bu.name,
            active: t.active,
          })),
        ),
      ),
    [tree],
  );

  const loadAll = useCallback(
    async (refresh = false) => {
      if (refresh) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const [disc, models] = await Promise.all([
          discoverModelGarden({ refresh }),
          getModels(),
        ]);
        setDiscovery(disc);
        setCatalogModels(models);
        setLastFetchedAt(disc.cachedAt ?? new Date().toISOString());
        if (refresh) {
          pushToast({
            variant: disc.liveDiscoveryStatus === 'live' ? 'success' : 'info',
            title:
              disc.liveDiscoveryStatus === 'live'
                ? 'Model Garden refreshed from Google Cloud'
                : 'Using offline Model Garden fallback',
            description: `${pluralize(disc.presets.length, 'MaaS model')} discovered.`,
          });
        }
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : 'Could not load Vertex AI Model Garden models.',
        );
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [pushToast],
  );

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  const presets = discovery?.presets ?? [];
  const catalogByKey = useMemo(() => indexCatalogModels(catalogModels), [catalogModels]);

  const publisherFilters = useMemo(() => buildDynamicPublisherFilters(presets), [presets]);

  const availableRegions = useMemo(() => {
    const set = new Set<string>();
    for (const p of presets) {
      const locs =
        p.supportedLocations && p.supportedLocations.length > 0
          ? p.supportedLocations
          : [p.defaultLocation || 'global'];
      for (const loc of locs) {
        if (loc.trim()) set.add(loc.trim());
      }
    }
    return [...set].sort((a, b) => {
      if (a === 'global') return -1;
      if (b === 'global') return 1;
      return a.localeCompare(b);
    });
  }, [presets]);

  const summaryCounts = useMemo(() => {
    let active = 0;
    let ready = 0;
    let needsEnable = 0;
    for (const p of presets) {
      if (isPresetActiveInCatalog(p, catalogByKey)) {
        active += 1;
      } else if (needsGcpEnablement(p.gcpEnablementStatus)) {
        needsEnable += 1;
      } else {
        ready += 1;
      }
    }
    return {
      total: presets.length,
      publishers: publisherFilters.length,
      active,
      ready,
      needsEnable,
    };
  }, [presets, catalogByKey, publisherFilters.length]);

  const filtered = useMemo(
    () =>
      filterGardenPresets(presets, catalogByKey, {
        search,
        publisher,
        status: statusFilter,
        region: regionFilter,
        showPreview,
      }),
    [presets, catalogByKey, search, publisher, statusFilter, regionFilter, showPreview],
  );

  useEffect(() => {
    setPage(1);
  }, [search, publisher, statusFilter, regionFilter, showPreview]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageRows = useMemo(
    () => filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filtered, safePage],
  );
  const maxOutputRate = useMemo(
    () => Math.max(0, ...presets.map((p) => p.outputUsdPer1m)),
    [presets],
  );

  async function handleQuickActivate(preset: ModelGardenPreset) {
    if (!canManage) return;
    const { publisher: pubSlug, modelSlug } = parsePublisherAndSlug({
      publisher: preset.publisher,
      provider: preset.provider,
      upstreamModelId: preset.upstreamModelId,
      resourceName: preset.resourceName,
      modelId: preset.modelId,
    });
    const requestedLocation = preset.defaultLocation || preset.supportedLocations?.[0] || 'global';
    setActivatingId(preset.modelId);
    setProbeErrorBanner(null);
    try {
      const res = await quickActivateModelGardenModel({
        publisher: pubSlug,
        modelSlug,
        displayName: preset.displayName,
        modelId: preset.modelId,
        location: requestedLocation || undefined,
        projectId: discovery?.projectId || capabilities.gcpProjectId || undefined,
        inputUsdPer1m: preset.inputUsdPer1m,
        outputUsdPer1m: preset.outputUsdPer1m,
        cachedInputUsdPer1m: preset.cachedInputUsdPer1m,
        thinkingOutputUsdPer1m: preset.thinkingOutputUsdPer1m,
        tier: preset.tier,
        lifecycleStatus: 'active',
      });

      if (res.activated) {
        pushToast({
          variant: 'success',
          title: `${preset.displayName} is now active in the gateway`,
          description: 'Live probe passed and routing synced automatically.',
        });
        await loadAll(false);
        return;
      }

      const failedCheck = res.probe.checks.find((c) => c.status === 'fail');
      const triedLocations =
        res.triedLocations && res.triedLocations.length > 0
          ? res.triedLocations
          : res.enablementActionRequired?.triedLocations &&
              res.enablementActionRequired.triedLocations.length > 0
            ? res.enablementActionRequired.triedLocations
            : [requestedLocation];
      const canEnablePartner =
        needsGcpEnablement(preset.gcpEnablementStatus) ||
        Boolean(preset.partnerServiceName) ||
        Boolean(preset.requiresDataSharingProvider);

      if (res.enablementActionRequired) {
        const action = res.enablementActionRequired;
        const target = extractModelGardenTargetFromPreset(
          preset,
          discovery?.projectId ?? capabilities.gcpProjectId ?? null,
          {
            ...action,
            triedLocations,
          },
        );
        if (action.code === 'VERTEX_MODEL_ACCESS_UNAVAILABLE') {
          const sanitized = sanitizeProbeErrorDetail(
            action.message || failedCheck?.detail,
            preset.displayName,
            action.rawDetail ?? failedCheck?.rawDetail ?? null,
          );
          setProbeErrorBanner({
            modelName: preset.displayName,
            summary: sanitized.summary,
            remediation: failedCheck?.remediation
              ? sanitizeProbeErrorDetail(failedCheck.remediation, preset.displayName).summary
              : null,
            triedLocations,
            rawDetail: sanitized.rawDetail,
            consoleEnableUrl: action.consoleEnableUrl ?? preset.consoleEnableUrl ?? null,
            canEnableInVertex: canEnablePartner,
            preset,
          });
          pushToast({
            variant: 'warning',
            title: `${preset.displayName} needs Model Garden access`,
            description: summarizeProbeToast(sanitized.summary),
          });
        }
        setEnableTarget({ preset, target });
        return;
      }

      const sanitized = sanitizeProbeErrorDetail(
        failedCheck?.detail,
        preset.displayName,
        failedCheck?.rawDetail ?? null,
      );
      const cleanRemediation = failedCheck?.remediation
        ? sanitizeProbeErrorDetail(failedCheck.remediation, preset.displayName).summary
        : null;
      const detectedAction = failedCheck
        ? detectModelGardenEnablementAction({
            detail: failedCheck.detail,
            remediation: failedCheck.remediation,
            publisher: pubSlug,
            provider: preset.provider,
          })
        : null;

      setProbeErrorBanner({
        modelName: preset.displayName,
        summary: sanitized.summary,
        remediation: cleanRemediation,
        triedLocations,
        rawDetail: sanitized.rawDetail,
        consoleEnableUrl: preset.consoleEnableUrl ?? null,
        canEnableInVertex:
          canEnablePartner ||
          Boolean(detectedAction && detectedAction.code !== 'VERTEX_MODEL_ACCESS_UNAVAILABLE'),
        preset,
      });
      pushToast({
        variant: 'warning',
        title: `${preset.displayName} could not be activated`,
        description: summarizeProbeToast(sanitized.summary),
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Quick activate request failed.';
      const sanitized = sanitizeProbeErrorDetail(rawMsg, preset.displayName);
      setProbeErrorBanner({
        modelName: preset.displayName,
        summary: sanitized.summary,
        triedLocations: [requestedLocation],
        rawDetail: sanitized.rawDetail,
        consoleEnableUrl: preset.consoleEnableUrl ?? null,
        canEnableInVertex:
          needsGcpEnablement(preset.gcpEnablementStatus) ||
          Boolean(preset.partnerServiceName) ||
          Boolean(preset.requiresDataSharingProvider),
        preset,
      });
      pushToast({
        variant: 'error',
        title: `Could not activate ${preset.displayName}`,
        description: summarizeProbeToast(sanitized.summary),
      });
    } finally {
      setActivatingId(null);
    }
  }

  if (loading && !discovery) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-[104px] rounded-2xl" />
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Skeleton className="h-[78px] rounded-2xl" />
          <Skeleton className="h-[78px] rounded-2xl" />
          <Skeleton className="h-[78px] rounded-2xl" />
          <Skeleton className="h-[78px] rounded-2xl" />
        </div>
        <Skeleton className="h-[460px] rounded-2xl" />
      </div>
    );
  }

  if (error && !discovery) {
    return <LoadError what="Model Garden MaaS" detail={error} onRetry={() => void loadAll(true)} />;
  }

  const isLive = discovery?.liveDiscoveryStatus === 'live';
  const hasFilters =
    Boolean(search.trim()) ||
    publisher !== 'all' ||
    statusFilter !== 'all' ||
    regionFilter !== 'all' ||
    !showPreview;

  return (
    <div className="space-y-[18px]" data-testid="model-garden-browser">
      {/* Live Discovery Header Bar */}
      <section className="anim-rise flex flex-wrap items-center gap-4 rounded-2xl border border-line bg-card p-4 shadow-[var(--elevation-card)]">
        <div className="flex min-w-0 flex-1 items-start gap-3 basis-64">
          <IconTile icon={Sparkles} tone="blue" size="lg" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lead font-semibold text-secondary-ink">
                Vertex AI Model Garden (MaaS)
              </h2>
              <span data-testid="garden-discovery-status-chip">
                <Chip tone={isLive ? 'good' : 'warn'} icon={isLive ? Radio : Cloud}>
                  {isLive ? 'Live from Vertex AI' : 'Offline fallback'}
                </Chip>
              </span>
              {discovery?.pricingHintsSource === 'gateway_litellm' ? (
                <Chip tone="blue">Live gateway pricing</Chip>
              ) : null}
            </div>
            <p className="mt-0.5 text-small text-mid">
              {pluralize(summaryCounts.total, 'MaaS model')} across{' '}
              {pluralize(summaryCounts.publishers, 'publisher')}
              {discovery?.projectId ? ` in ${discovery.projectId}` : ''}
              {lastFetchedAt ? ` · Updated ${formatRelativeTime(lastFetchedAt)}` : ''}
            </p>
            {discovery?.liveDiscoveryMessage && !isLive ? (
              <p className="mt-1 text-caption text-warn">{discovery.liveDiscoveryMessage}</p>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="btn-refresh-model-garden"
            disabled={refreshing}
            onClick={() => void loadAll(true)}
            className="ledger-btn-secondary"
          >
            <RefreshCw
              className={cn('size-3.5', refreshing && 'animate-spin')}
              strokeWidth={1.75}
              aria-hidden="true"
            />
            {refreshing ? 'Refreshing…' : 'Refresh from Vertex AI'}
          </button>
        </div>
      </section>

      {/* Clickable Summary Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          {
            id: 'all' as GardenStatusFilter,
            label: 'Discovered MaaS',
            value: summaryCounts.total,
            sub: `${pluralize(summaryCounts.publishers, 'publisher')}`,
            tone: 'text-secondary-ink',
          },
          {
            id: 'active' as GardenStatusFilter,
            label: 'Active in gateway',
            value: summaryCounts.active,
            sub: 'Routable for users now',
            tone: 'text-good',
          },
          {
            id: 'ready' as GardenStatusFilter,
            label: 'Ready to activate',
            value: summaryCounts.ready,
            sub: '1-click probe & enable',
            tone: 'text-plot',
          },
          {
            id: 'needs_enablement' as GardenStatusFilter,
            label: 'Needs GCP enablement',
            value: summaryCounts.needsEnable,
            sub: 'EULA, partner API, or data sharing',
            tone: summaryCounts.needsEnable > 0 ? 'text-warn' : 'text-mid',
          },
        ].map((card) => {
          const selected = statusFilter === card.id;
          return (
            <button
              key={card.id}
              type="button"
              aria-pressed={selected}
              data-testid={`garden-kpi-${card.id}`}
              onClick={() => setStatusFilter(card.id)}
              className={cn(
                'anim-rise flex flex-col rounded-2xl border bg-card px-4 py-3 text-left shadow-[var(--elevation-card)] transition-colors',
                selected
                  ? 'border-plot bg-accent-subtle/40'
                  : 'border-line hover:border-line-strong',
              )}
            >
              <span className="text-caption font-medium text-muted">{card.label}</span>
              <span className={cn('mt-1 font-mono-tabular text-title font-semibold', card.tone)}>
                {card.value.toLocaleString('en-US')}
              </span>
              <span className="mt-0.5 text-caption text-mid">{card.sub}</span>
            </button>
          );
        })}
      </div>

      {probeErrorBanner ? (
        <ModelGardenProbeErrorBanner
          banner={probeErrorBanner}
          onOpenEnableDialog={() =>
            setEnableTarget({
              preset: probeErrorBanner.preset,
              target: extractModelGardenTargetFromPreset(
                probeErrorBanner.preset,
                discovery?.projectId ?? capabilities.gcpProjectId ?? null,
                {
                  consoleEnableUrl: probeErrorBanner.consoleEnableUrl,
                  triedLocations: probeErrorBanner.triedLocations,
                },
              ),
            })
          }
          onCustomize={() => setCustomizePreset(probeErrorBanner.preset)}
          onDismiss={() => setProbeErrorBanner(null)}
        />
      ) : null}

      {/* Filter Bar + Dynamic Publisher Chips */}
      <div className="space-y-3 rounded-2xl border border-line bg-card p-4 shadow-[var(--elevation-card)]">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative w-full sm:w-72">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted"
              aria-hidden="true"
            />
            <input
              type="search"
              data-testid="garden-search-input"
              aria-label="Search Model Garden models"
              placeholder="Search models or publishers…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="preline-search-soft pr-8 pl-8"
            />
            {search ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setSearch('')}
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-muted hover:text-ink"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <select
            aria-label="Filter by enablement status"
            data-testid="garden-status-filter"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as GardenStatusFilter)}
            className="ledger-input w-auto min-w-[175px]"
          >
            <option value="all">All statuses</option>
            <option value="active">Active in gateway</option>
            <option value="ready">Ready to activate</option>
            <option value="needs_enablement">Needs GCP enablement</option>
          </select>

          <select
            aria-label="Filter by Vertex AI region"
            data-testid="garden-region-filter"
            value={regionFilter}
            onChange={(e) => setRegionFilter(e.target.value)}
            className="ledger-input w-auto min-w-[140px]"
          >
            <option value="all">All regions</option>
            {availableRegions.map((loc) => (
              <option key={loc} value={loc}>
                {loc}
              </option>
            ))}
          </select>

          <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-line bg-paper px-3 py-1.5 text-small text-ink">
            <input
              type="checkbox"
              data-testid="garden-show-preview-toggle"
              checked={showPreview}
              onChange={(e) => setShowPreview(e.target.checked)}
              className="size-4 accent-plot"
            />
            <span>Show preview / experimental</span>
          </label>

          <span className="ml-auto font-mono-tabular text-small text-muted">
            {filtered.length === presets.length
              ? pluralize(presets.length, 'model')
              : `${filtered.length} of ${pluralize(presets.length, 'model')}`}
          </span>
        </div>

        {/* Dynamically Generated Publisher Chips */}
        <div
          role="group"
          aria-label="Filter by publisher"
          data-testid="garden-publisher-filters"
          className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5"
        >
          <button
            type="button"
            aria-pressed={publisher === 'all'}
            data-testid="garden-publisher-chip-all"
            onClick={() => setPublisher('all')}
            className={cn(
              'inline-flex min-h-[30px] shrink-0 items-center gap-1.5 rounded-full border px-3 text-small font-medium transition-colors',
              publisher === 'all'
                ? 'border-plot bg-accent-subtle text-plot'
                : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
            )}
          >
            All publishers
            <span className="font-mono-tabular text-caption opacity-80">{presets.length}</span>
          </button>
          {publisherFilters.map((pub) => {
            const active = publisher === pub.key;
            return (
              <button
                key={pub.key}
                type="button"
                aria-pressed={active}
                data-testid={`garden-publisher-chip-${pub.key}`}
                onClick={() => setPublisher(pub.key)}
                className={cn(
                  'inline-flex min-h-[30px] shrink-0 items-center gap-1.5 rounded-full border px-3 text-small font-medium transition-colors',
                  active
                    ? 'border-plot bg-accent-subtle text-plot'
                    : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
                )}
              >
                <ModelVendorIcon provider={pub.provider} size={13} />
                <span>{pub.label}</span>
                <span className="font-mono-tabular text-caption opacity-80">{pub.count}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Discovered Models Table */}
      {pageRows.length > 0 ? (
        <Table
          label="Vertex AI Model Garden MaaS models"
          minWidth={920}
          testId="model-garden-table"
          className="[&_td]:px-3 [&_th]:px-3"
          footer={
            totalPages > 1 ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-paper/60 px-4 py-2.5 text-small text-mid">
                <span className="font-mono-tabular">
                  Showing {(safePage - 1) * PAGE_SIZE + 1}–
                  {Math.min(safePage * PAGE_SIZE, filtered.length)} of {filtered.length}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={safePage <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    <ChevronLeft className="size-3.5" aria-hidden="true" />
                    Previous
                  </button>
                  <span className="px-2 font-mono-tabular text-caption text-ink">
                    Page {safePage} of {totalPages}
                  </span>
                  <button
                    type="button"
                    disabled={safePage >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    Next
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            ) : undefined
          }
        >
          <thead>
            <tr>
              <Th>Model</Th>
              <Th>Regions</Th>
              <Th>Price (1M tokens)</Th>
              <Th>Google Cloud &amp; gateway status</Th>
              <Th align="right" className="w-[1%] whitespace-nowrap">
                Actions
              </Th>
            </tr>
          </thead>
          <tbody>
            {pageRows.map((preset) => {
              const { publisher: pubSlug, modelSlug } = parsePublisherAndSlug({
                publisher: preset.publisher,
                provider: preset.provider,
                upstreamModelId: preset.upstreamModelId,
                resourceName: preset.resourceName,
                modelId: preset.modelId,
              });
              const activeEntry = isPresetActiveInCatalog(preset, catalogByKey);
              const stageChip = launchStageChip(preset.launchStage);
              const locations =
                preset.supportedLocations && preset.supportedLocations.length > 0
                  ? preset.supportedLocations
                  : [preset.defaultLocation || 'global'];
              const gcpBadge = gcpStatusBadge(preset.gcpEnablementStatus);
              const requiresEnable = needsGcpEnablement(preset.gcpEnablementStatus);
              const activating = activatingId === preset.modelId;
              const rateWidth =
                maxOutputRate > 0 ? Math.max(4, (100 * preset.outputUsdPer1m) / maxOutputRate) : 4;

              return (
                <tr key={`${pubSlug}/${modelSlug}`} data-testid={`garden-row-${preset.modelId}`}>
                  <td>
                    <div className="flex items-center gap-2.5">
                      <VendorMark
                        provider={preset.provider !== 'vertex_partner' ? preset.provider : pubSlug}
                        size={32}
                      />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-body font-semibold text-ink">
                            {preset.displayName}
                          </span>
                          {stageChip ? <Chip tone={stageChip.tone}>{stageChip.label}</Chip> : null}
                        </div>
                        <p
                          title={`publishers/${pubSlug}/models/${modelSlug}`}
                          className="max-w-[230px] truncate font-code text-caption text-muted"
                        >
                          publishers/{pubSlug}/models/{modelSlug}
                        </p>
                      </div>
                    </div>
                  </td>

                  <td>
                    <div
                      className="flex flex-wrap items-center gap-1"
                      title={locations.join(', ')}
                    >
                      {locations.slice(0, 3).map((loc) => (
                        <Chip key={loc} tone="plain" className="font-mono-tabular">
                          {loc}
                        </Chip>
                      ))}
                      {locations.length > 3 ? (
                        <Chip tone="plain" className="font-mono-tabular">
                          +{locations.length - 3}
                        </Chip>
                      ) : null}
                    </div>
                  </td>

                  <td>
                    <div className="min-w-[168px]">
                      <div className="flex items-center gap-1.5 whitespace-nowrap font-mono-tabular text-small text-ink">
                        <span className="whitespace-nowrap">
                          {formatModelRate(preset.inputUsdPer1m)} in ·{' '}
                          {formatModelRate(preset.outputUsdPer1m)} out
                        </span>
                        <span className="shrink-0 rounded bg-well px-1.5 py-0.5 text-caption text-muted">
                          {pricingSourceLabel(preset.pricingSource)}
                        </span>
                      </div>
                      <span
                        aria-hidden="true"
                        className="mt-1.5 block h-1.5 w-28 overflow-hidden rounded-full bg-well"
                      >
                        <span
                          style={{ width: `${rateWidth}%` }}
                          className="block h-full rounded-full bg-[var(--viz-1)]"
                        />
                      </span>
                    </div>
                  </td>

                  <td>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {activeEntry ? (
                        <Chip tone="good" icon={CheckCircle2}>
                          Active in gateway
                        </Chip>
                      ) : (
                        <span title={gcpBadge.title}>
                          <Chip tone={gcpBadge.tone} icon={gcpBadge.icon}>
                            {gcpBadge.label}
                          </Chip>
                        </span>
                      )}
                      {activeEntry?.lifecycleStatus === 'pilot' ? (
                        <Chip tone="blue">Pilot</Chip>
                      ) : null}
                    </div>
                  </td>

                  <td className="text-right align-middle whitespace-nowrap">
                    {activeEntry ? (
                      <div className="inline-flex flex-nowrap items-center justify-end gap-1.5">
                        <button
                          type="button"
                          data-testid={`btn-open-catalog-${preset.modelId}`}
                          onClick={() =>
                            navigate({ page: 'models', params: { item: activeEntry.modelId } })
                          }
                          className="ledger-btn-secondary ledger-btn-sm shrink-0 whitespace-nowrap"
                        >
                          Open in catalog
                          <ArrowRight className="size-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    ) : canManage ? (
                      requiresEnable ? (
                        <div className="inline-flex flex-col items-end gap-1">
                          <button
                            type="button"
                            data-testid={`btn-enable-garden-${preset.modelId}`}
                            onClick={() =>
                              setEnableTarget({
                                preset,
                                target: extractModelGardenTargetFromPreset(
                                  preset,
                                  discovery?.projectId ?? capabilities.gcpProjectId ?? null,
                                ),
                              })
                            }
                            className="ledger-btn-secondary ledger-btn-sm shrink-0 border-status-alert-border whitespace-nowrap text-warn"
                          >
                            Enable in Vertex AI
                          </button>
                          <div className="inline-flex flex-nowrap items-center justify-end gap-1.5">
                            <button
                              type="button"
                              data-testid={`btn-quick-activate-${preset.modelId}`}
                              disabled={activating || activatingId !== null}
                              aria-busy={activating}
                              onClick={() => void handleQuickActivate(preset)}
                              className="ledger-btn-primary ledger-btn-sm shrink-0 whitespace-nowrap"
                            >
                              {activating ? 'Testing…' : 'Test and activate'}
                            </button>
                            <button
                              type="button"
                              data-testid={`btn-customize-garden-${preset.modelId}`}
                              onClick={() => setCustomizePreset(preset)}
                              title="Customize pricing, alias, downgrade target, or pilot teams"
                              className="ledger-btn-secondary ledger-btn-sm shrink-0 whitespace-nowrap"
                            >
                              <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                              Customize…
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="inline-flex flex-nowrap items-center justify-end gap-1.5">
                          <button
                            type="button"
                            data-testid={`btn-quick-activate-${preset.modelId}`}
                            disabled={activating || activatingId !== null}
                            aria-busy={activating}
                            onClick={() => void handleQuickActivate(preset)}
                            className="ledger-btn-primary ledger-btn-sm shrink-0 whitespace-nowrap"
                          >
                            {activating ? 'Testing…' : 'Test and activate'}
                          </button>
                          <button
                            type="button"
                            data-testid={`btn-customize-garden-${preset.modelId}`}
                            onClick={() => setCustomizePreset(preset)}
                            title="Customize pricing, alias, downgrade target, or pilot teams"
                            className="ledger-btn-secondary ledger-btn-sm shrink-0 whitespace-nowrap"
                          >
                            <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                            Customize…
                          </button>
                        </div>
                      )
                    ) : (
                      <span className="text-caption text-muted">Read-only</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      ) : (
        <div className="rounded-2xl border border-line bg-card shadow-[var(--elevation-card)]">
          <EmptyArt
            scene={hasFilters ? 'search' : 'list'}
            title={hasFilters ? 'No matching Model Garden models' : 'No Model Garden models discovered'}
            detail={
              hasFilters
                ? 'Try clearing filters or enabling preview and experimental models.'
                : 'Click Refresh from Vertex AI to query Vertex AI Model Garden.'
            }
            action={
              hasFilters ? (
                <button
                  type="button"
                  onClick={() => {
                    setSearch('');
                    setPublisher('all');
                    setStatusFilter('all');
                    setRegionFilter('all');
                    setShowPreview(true);
                  }}
                  className="ledger-btn-secondary"
                >
                  Reset filters
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void loadAll(true)}
                  className="ledger-btn-secondary"
                >
                  Refresh from Vertex AI
                </button>
              )
            }
          />
        </div>
      )}

      <EnableModelGardenDialog
        open={enableTarget !== null}
        target={enableTarget?.target ?? null}
        onClose={() => setEnableTarget(null)}
        onEnabled={async () => {
          await loadAll(true);
        }}
        afterEnabledActionLabel="Test and activate in gateway"
        onAfterEnabledAction={
          enableTarget
            ? async () => {
                const preset = enableTarget.preset;
                setEnableTarget(null);
                await handleQuickActivate(preset);
              }
            : undefined
        }
      />

      <ModelOnboardingWizard
        open={customizePreset !== null}
        initialPreset={customizePreset}
        onClose={() => setCustomizePreset(null)}
        existingModels={catalogModels}
        teams={teams}
        onCreated={async () => {
          setCustomizePreset(null);
          await loadAll(false);
        }}
      />
    </div>
  );
}
