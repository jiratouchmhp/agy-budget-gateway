import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  sortModelGardenPresets,
  type ModelCatalogEntry,
  type ModelGardenDiscoveryResponse,
  type ModelGardenEnablementStatus,
  type ModelGardenLaunchStage,
  type ModelGardenPreset,
  type ModelGardenSortMode,
  type ModelProvider,
} from '@agy/shared';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Cloud,
  ExternalLink,
  FileText,
  Play,
  Radio,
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
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { VendorMark } from '../ui/Face';
import { FilterBar, FilterSelect, RefreshButton, SearchBox } from '../ui/FilterBar';
import { MenuButton, type MenuItem } from '../ui/Menu';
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
import { shortRate } from './catalog/modelText';

export type GardenStatusFilter = 'all' | 'active' | 'ready' | 'needs_enablement';

export const GARDEN_SORT_OPTIONS: ReadonlyArray<{ value: ModelGardenSortMode; label: string }> = [
  { value: 'newest', label: 'Newest first' },
  { value: 'active', label: 'Active first' },
  { value: 'lowest_cost', label: 'Lowest cost' },
  { value: 'name', label: 'Name A–Z' },
];

export function parseGardenSortMode(raw: string | undefined): ModelGardenSortMode {
  if (raw === 'active' || raw === 'lowest_cost' || raw === 'name' || raw === 'newest') {
    return raw;
  }
  return 'newest';
}

export function parseGardenStatusFilter(raw: string | undefined): GardenStatusFilter {
  if (raw === 'active' || raw === 'ready' || raw === 'needs_enablement') {
    return raw;
  }
  return 'all';
}

/** Square-root width scaling matching CatalogTable so $0.50–$2.00 rates stay readable next to $40 models. */
export function computeGardenPriceBarWidth(outputUsdPer1m: number, maxOutputRate: number): number {
  if (maxOutputRate <= 0 || outputUsdPer1m <= 0) return 4;
  return Math.max(4, Math.min(100, 100 * Math.sqrt(outputUsdPer1m / maxOutputRate)));
}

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

/** Formats a compact readable publisher/model slug (e.g. `anthropic/claude-haiku-4-5`) for table display. */
export function formatCompactGardenPath(publisher: string, modelSlug: string): string {
  const pub = publisher.trim().replace(/^publishers\//i, '').replace(/\/+$/, '');
  const slug = modelSlug.trim().replace(/^models\//i, '').replace(/^\/+/, '');
  if (!pub) return slug;
  if (!slug) return pub;
  return `${pub}/${slug}`;
}

export function gcpStatusBadge(status?: ModelGardenEnablementStatus): {
  label: string;
  tone: Tone;
  icon: typeof CheckCircle2;
  title?: string;
} {
  switch (status) {
    case 'ready_1p':
      return {
        label: 'Ready (1P)',
        tone: 'blue',
        icon: Sparkles,
        title: 'First-party Google model ready to activate',
      };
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
      return {
        label: 'Needs enablement',
        tone: 'warn',
        icon: AlertTriangle,
        title: 'Enable the partner service in Google Cloud before activating',
      };
    default:
      return { label: 'Check on activate', tone: 'plain', icon: Cloud };
  }
}

/** Builds overflow menu items for a Model Garden MaaS table row. */
export function buildGardenRowMenuItems(params: {
  preset: ModelGardenPreset;
  requiresEnable: boolean;
  activating: boolean;
  anyActivating: boolean;
  onQuickActivate: () => void;
  onCustomize: () => void;
}): MenuItem[] {
  const { preset, requiresEnable, activating, anyActivating, onQuickActivate, onCustomize } = params;
  const items: MenuItem[] = [];
  if (requiresEnable) {
    items.push({
      id: 'quick-activate',
      label: activating ? 'Testing…' : 'Test and activate now',
      hint: 'Run live probe if already enabled in Google Cloud',
      icon: Play,
      disabled: activating || anyActivating,
      onSelect: onQuickActivate,
    });
  }
  items.push({
    id: 'customize',
    label: 'Customize before adding…',
    hint: 'Set custom alias, pricing, or pilot teams',
    icon: SlidersHorizontal,
    onSelect: onCustomize,
  });
  if (isSafeGcpConsoleUrl(preset.consoleEnableUrl)) {
    items.push({
      id: 'open-gcp',
      label: 'Open in Google Cloud',
      icon: ExternalLink,
      href: preset.consoleEnableUrl!,
    });
  }
  return items;
}

/** Uniform single-line row action cell (`[Primary CTA] + [⋯]`) across all Model Garden states. */
export function ModelGardenRowActions({
  preset,
  activeEntry,
  canManage,
  activating,
  anyActivating,
  onOpenCatalog,
  onEnable,
  onQuickActivate,
  onCustomize,
}: {
  preset: ModelGardenPreset;
  activeEntry: ModelCatalogEntry | null;
  canManage: boolean;
  activating: boolean;
  anyActivating: boolean;
  onOpenCatalog: (modelId: string) => void;
  onEnable: () => void;
  onQuickActivate: () => void;
  onCustomize: () => void;
}) {
  if (activeEntry) {
    return (
      <div className="inline-flex flex-nowrap items-center justify-end gap-1.5">
        <button
          type="button"
          data-testid={`btn-open-catalog-${preset.modelId}`}
          onClick={() => onOpenCatalog(activeEntry.modelId)}
          className="ledger-btn-secondary ledger-btn-sm shrink-0 whitespace-nowrap"
        >
          Open in catalog
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    );
  }

  if (!canManage) {
    return <span className="text-caption text-muted">Read-only</span>;
  }

  const requiresEnable = needsGcpEnablement(preset.gcpEnablementStatus);
  const menuItems = buildGardenRowMenuItems({
    preset,
    requiresEnable,
    activating,
    anyActivating,
    onQuickActivate,
    onCustomize,
  });

  if (requiresEnable) {
    return (
      <div className="inline-flex flex-nowrap items-center justify-end gap-1.5">
        <button
          type="button"
          data-testid={`btn-enable-garden-${preset.modelId}`}
          onClick={onEnable}
          className="ledger-btn-secondary ledger-btn-sm shrink-0 border-status-alert-border bg-warn-soft/45 whitespace-nowrap text-warn hover:bg-warn-soft"
        >
          Enable in Vertex AI
        </button>
        <MenuButton
          icon
          label={`More actions for ${preset.displayName}`}
          items={menuItems}
          testId={`garden-actions-${preset.modelId}`}
        />
      </div>
    );
  }

  return (
    <div className="inline-flex flex-nowrap items-center justify-end gap-1.5">
      <button
        type="button"
        data-testid={`btn-quick-activate-${preset.modelId}`}
        disabled={activating || anyActivating}
        aria-busy={activating}
        onClick={onQuickActivate}
        className="ledger-btn-primary ledger-btn-sm shrink-0 whitespace-nowrap"
      >
        {activating ? 'Testing…' : 'Test and activate'}
      </button>
      <MenuButton
        icon
        label={`More actions for ${preset.displayName}`}
        items={menuItems}
        testId={`garden-actions-${preset.modelId}`}
      />
    </div>
  );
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
  const { route, navigate, setParams } = useRoute();
  const { can, capabilities, tree } = useSession();
  const { pushToast } = useToast();
  const canManage = can.canManageModelsAndVault;

  const [discovery, setDiscovery] = useState<ModelGardenDiscoveryResponse | null>(null);
  const [catalogModels, setCatalogModels] = useState<ModelCatalogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastFetchedAt, setLastFetchedAt] = useState<string | null>(null);

  const search = route.params.q ?? '';
  const publisher = route.params.source ?? 'all';
  const statusFilter = parseGardenStatusFilter(route.params.status);
  const regionFilter = route.params.scope ?? 'all';
  const sortBy = parseGardenSortMode(route.params.sort);
  const [showPreview, setShowPreview] = useState(true);
  const [page, setPage] = useState(1);

  const updateFilterParams = useCallback(
    (patch: {
      q?: string | undefined;
      source?: string | undefined;
      status?: string | undefined;
      scope?: string | undefined;
      sort?: string | undefined;
    }) => {
      setParams(patch, { replace: true });
    },
    [setParams],
  );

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

  const filtered = useMemo(() => {
    const matched = filterGardenPresets(presets, catalogByKey, {
      search,
      publisher,
      status: statusFilter,
      region: regionFilter,
      showPreview,
    });
    return sortModelGardenPresets(matched, sortBy, {
      isActiveInCatalog: (preset) => Boolean(isPresetActiveInCatalog(preset, catalogByKey)),
    });
  }, [presets, catalogByKey, search, publisher, statusFilter, regionFilter, showPreview, sortBy]);

  useEffect(() => {
    setPage(1);
  }, [search, publisher, statusFilter, regionFilter, showPreview, sortBy]);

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
      <div className="space-y-[18px]">
        <Skeleton className="h-[116px] rounded-2xl" />
        <Skeleton className="h-[92px] rounded-2xl" />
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
      {/* Compact Live Discovery Header + Clickable Status KPI Strip */}
      <section className="anim-rise overflow-hidden rounded-2xl border border-line bg-card shadow-[var(--elevation-card)]">
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-line bg-paper/50 px-4 py-2.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1">
            <Sparkles className="size-4 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
            <h2 className="text-body font-semibold text-secondary-ink">
              Vertex AI Model Garden (MaaS)
            </h2>
            <span data-testid="garden-discovery-status-chip">
              <Chip tone={isLive ? 'good' : 'warn'} icon={isLive ? Radio : Cloud}>
                {isLive ? 'Live from Vertex AI' : 'Offline fallback'}
              </Chip>
            </span>
            {discovery?.pricingHintsSource === 'gateway_litellm' ? (
              <Chip tone="blue">Live pricing</Chip>
            ) : null}
            {(discovery?.projectId || lastFetchedAt) ? (
              <span className="text-caption text-muted">
                {[
                  discovery?.projectId ?? null,
                  lastFetchedAt ? `Updated ${formatRelativeTime(lastFetchedAt)}` : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            ) : null}
          </div>
          <RefreshButton
            testId="btn-refresh-model-garden"
            loading={refreshing}
            onClick={() => void loadAll(true)}
            label={refreshing ? 'Refreshing…' : 'Refresh'}
          />
        </div>

        {discovery?.liveDiscoveryMessage && !isLive ? (
          <p className="border-b border-line bg-warn-soft/35 px-4 py-1.5 text-caption text-warn">
            {discovery.liveDiscoveryMessage}
          </p>
        ) : null}

        <div className="grid grid-cols-2 divide-y divide-line sm:grid-cols-4 sm:divide-x sm:divide-y-0">
          {[
            {
              id: 'all' as GardenStatusFilter,
              label: 'Discovered MaaS',
              value: summaryCounts.total,
              sub: pluralize(summaryCounts.publishers, 'publisher'),
              tone: 'text-secondary-ink',
            },
            {
              id: 'active' as GardenStatusFilter,
              label: 'Active in gateway',
              value: summaryCounts.active,
              sub: 'Routable now',
              tone: 'text-good',
            },
            {
              id: 'ready' as GardenStatusFilter,
              label: 'Ready to activate',
              value: summaryCounts.ready,
              sub: '1-click activate',
              tone: 'text-plot',
            },
            {
              id: 'needs_enablement' as GardenStatusFilter,
              label: 'Needs enablement',
              value: summaryCounts.needsEnable,
              sub: 'EULA or partner API',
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
                onClick={() =>
                  updateFilterParams({ status: card.id === 'all' ? undefined : card.id })
                }
                className={cn(
                  'relative flex flex-col px-4 py-2.5 text-left transition-colors',
                  selected ? 'bg-accent-subtle/45' : 'hover:bg-paper/70',
                )}
              >
                {selected ? (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 bottom-0 h-0.5 bg-plot"
                  />
                ) : null}
                <span className="text-caption font-medium text-muted">{card.label}</span>
                <div className="mt-0.5 flex items-baseline gap-2">
                  <span className={cn('font-mono-tabular text-lead font-semibold', card.tone)}>
                    {card.value.toLocaleString('en-US')}
                  </span>
                  <span className="truncate text-caption text-mid">{card.sub}</span>
                </div>
              </button>
            );
          })}
        </div>
      </section>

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

      {/* Compact Filter Bar + Dynamic Publisher Chips */}
      <div className="space-y-2.5 rounded-2xl border border-line bg-card px-4 py-3 shadow-[var(--elevation-card)]">
        <FilterBar
          testId="garden-filter-bar"
          actions={
            hasFilters ? (
              <div className="flex items-center gap-2">
                <span className="font-mono-tabular text-small whitespace-nowrap text-muted">
                  {filtered.length} of {presets.length}
                </span>
                <button
                  type="button"
                  data-testid="garden-reset-filters-btn"
                  onClick={() => {
                    updateFilterParams({
                      q: undefined,
                      source: undefined,
                      status: undefined,
                      scope: undefined,
                    });
                    setShowPreview(true);
                  }}
                  className="text-caption font-medium text-plot hover:underline"
                >
                  Reset
                </button>
              </div>
            ) : undefined
          }
        >
          <SearchBox
            testId="garden-search-input"
            label="Search Model Garden models"
            placeholder="Search models or publishers…"
            value={search}
            onChange={(next) => updateFilterParams({ q: next || undefined })}
            className="sm:w-56 xl:w-64"
          />

          <div className="inline-flex items-center gap-1.5">
            <label htmlFor="garden-sort-filter" className="text-caption whitespace-nowrap text-muted">
              Sort by
            </label>
            <FilterSelect
              id="garden-sort-filter"
              testId="garden-sort-filter"
              label="Sort by"
              value={sortBy}
              defaultValue="newest"
              onChange={(next) =>
                updateFilterParams({ sort: next === 'newest' ? undefined : next })
              }
              options={GARDEN_SORT_OPTIONS}
              selectClassName="min-w-[138px]"
            />
          </div>

          <FilterSelect
            id="garden-region-filter"
            testId="garden-region-filter"
            label="Filter by Vertex AI region"
            value={regionFilter}
            defaultValue="all"
            allLabel="All regions"
            onChange={(next) =>
              updateFilterParams({ scope: next === 'all' ? undefined : next })
            }
            options={availableRegions.map((loc) => ({ value: loc, label: loc }))}
            selectClassName="min-w-[125px]"
          />

          <label
            title="Include public preview, private preview, and experimental models"
            className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-[9px] border border-line bg-paper px-2.5 text-small whitespace-nowrap text-ink sm:h-9"
          >
            <input
              type="checkbox"
              data-testid="garden-show-preview-toggle"
              checked={showPreview}
              onChange={(e) => setShowPreview(e.target.checked)}
              className="size-4 accent-plot"
            />
            <span>Show preview</span>
          </label>
        </FilterBar>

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
            onClick={() => updateFilterParams({ source: undefined })}
            className={cn(
              'inline-flex min-h-[28px] shrink-0 items-center gap-1.5 rounded-full border px-3 text-small font-medium transition-colors',
              publisher === 'all'
                ? 'border-plot bg-accent-subtle text-plot'
                : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
            )}
          >
            All publishers
          </button>
          {publisherFilters.map((pub) => {
            const active = publisher === pub.key;
            return (
              <button
                key={pub.key}
                type="button"
                aria-pressed={active}
                data-testid={`garden-publisher-chip-${pub.key}`}
                onClick={() => updateFilterParams({ source: pub.key })}
                className={cn(
                  'inline-flex min-h-[28px] shrink-0 items-center gap-1.5 rounded-full border px-3 text-small font-medium transition-colors',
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
          minWidth={860}
          testId="model-garden-table"
          className="[&_td]:px-2.5 [&_th]:px-2.5 min-[1380px]:[&_td]:px-3 min-[1380px]:[&_th]:px-3"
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
              <Th title="Input and output USD per 1M tokens">Price (1M)</Th>
              <Th title="Google Cloud enablement and gateway activation status">Status</Th>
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
              const activating = activatingId === preset.modelId;
              const rateWidth = computeGardenPriceBarWidth(preset.outputUsdPer1m, maxOutputRate);

              return (
                <tr key={`${pubSlug}/${modelSlug}`} data-testid={`garden-row-${preset.modelId}`}>
                  <td>
                    <div className="flex items-center gap-2.5">
                      <VendorMark
                        provider={preset.provider !== 'vertex_partner' ? preset.provider : pubSlug}
                        size={30}
                      />
                      <div className="min-w-0 max-w-[205px] min-[1380px]:max-w-[280px]">
                        <div className="flex flex-nowrap items-center gap-1.5">
                          <span className="truncate text-body font-semibold text-ink">
                            {preset.displayName}
                          </span>
                          {stageChip ? (
                            <Chip tone={stageChip.tone} className="shrink-0">
                              {stageChip.label}
                            </Chip>
                          ) : null}
                        </div>
                        <p
                          title={`publishers/${pubSlug}/models/${modelSlug}`}
                          className="truncate font-code text-caption text-muted"
                        >
                          {formatCompactGardenPath(pubSlug, modelSlug)}
                        </p>
                      </div>
                    </div>
                  </td>

                  <td>
                    <div
                      className="flex flex-nowrap items-center gap-1 whitespace-nowrap"
                      title={locations.join(', ')}
                    >
                      <Chip tone="plain" className="font-mono-tabular whitespace-nowrap">
                        {locations[0]}
                      </Chip>
                      {locations.length > 1 ? (
                        <span className="hidden min-[1380px]:inline-flex">
                          <Chip tone="plain" className="font-mono-tabular whitespace-nowrap">
                            {locations[1]}
                          </Chip>
                        </span>
                      ) : null}
                      {locations.length > 1 ? (
                        <span className="inline-flex min-[1380px]:hidden">
                          <Chip tone="plain" className="font-mono-tabular whitespace-nowrap">
                            +{locations.length - 1}
                          </Chip>
                        </span>
                      ) : null}
                      {locations.length > 2 ? (
                        <span className="hidden min-[1380px]:inline-flex">
                          <Chip tone="plain" className="font-mono-tabular whitespace-nowrap">
                            +{locations.length - 2}
                          </Chip>
                        </span>
                      ) : null}
                    </div>
                  </td>

                  <td>
                    <div
                      className="min-w-[138px]"
                      title={`${formatModelRate(preset.inputUsdPer1m)} input, ${formatModelRate(preset.outputUsdPer1m)} output per 1M tokens (${pricingSourceLabel(preset.pricingSource)})`}
                    >
                      <div className="whitespace-nowrap font-mono-tabular text-small text-ink">
                        {shortRate(preset.inputUsdPer1m)} in · {shortRate(preset.outputUsdPer1m)} out
                      </div>
                      <div className="mt-1 flex items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className="block h-1.5 w-20 overflow-hidden rounded-full bg-well"
                        >
                          <span
                            style={{ width: `${rateWidth}%` }}
                            className="block h-full rounded-full bg-[var(--viz-1)]"
                          />
                        </span>
                        <span className="shrink-0 rounded bg-well px-1.5 py-px text-caption text-muted">
                          {pricingSourceLabel(preset.pricingSource)}
                        </span>
                      </div>
                    </div>
                  </td>

                  <td>
                    <div className="flex flex-nowrap items-center gap-1.5 whitespace-nowrap">
                      {activeEntry ? (
                        <span title="Active and routable in the gateway">
                          <Chip tone="good" icon={CheckCircle2} className="whitespace-nowrap">
                            Active
                          </Chip>
                        </span>
                      ) : (
                        <span title={gcpBadge.title}>
                          <Chip tone={gcpBadge.tone} icon={gcpBadge.icon} className="whitespace-nowrap">
                            {gcpBadge.label}
                          </Chip>
                        </span>
                      )}
                      {activeEntry?.lifecycleStatus === 'pilot' ? (
                        <Chip tone="blue" className="whitespace-nowrap">
                          Pilot
                        </Chip>
                      ) : null}
                    </div>
                  </td>

                  <td className="text-right align-middle whitespace-nowrap">
                    <ModelGardenRowActions
                      preset={preset}
                      activeEntry={activeEntry}
                      canManage={canManage}
                      activating={activating}
                      anyActivating={activatingId !== null}
                      onOpenCatalog={(modelId) =>
                        navigate({ page: 'models', params: { item: modelId } })
                      }
                      onEnable={() =>
                        setEnableTarget({
                          preset,
                          target: extractModelGardenTargetFromPreset(
                            preset,
                            discovery?.projectId ?? capabilities.gcpProjectId ?? null,
                          ),
                        })
                      }
                      onQuickActivate={() => void handleQuickActivate(preset)}
                      onCustomize={() => setCustomizePreset(preset)}
                    />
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
                    updateFilterParams({
                      q: undefined,
                      source: undefined,
                      status: undefined,
                      scope: undefined,
                    });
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
