import type {
  ModelArmorFilterState,
  ModelArmorRaiFilter,
} from '@agy/shared';
import type { ModelArmorTemplateInspection } from '../../api/client';
import {
  FileLock2,
  Link2Off,
  Scale,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { cn } from '../../utils/cn';
import { Card } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { RefreshButton } from '../ui/FilterBar';
import { LoadError, Skeleton } from '../ui/Page';

export interface ModelArmorFiltersCardProps {
  inspection: ModelArmorTemplateInspection | null;
  loading: boolean;
  error: string | null;
  protectionOff: boolean;
  onRefresh: () => void;
}

/** True only when the live Model Armor check succeeded against a configured template. */
export function isModelArmorLiveVerified(
  inspection: ModelArmorTemplateInspection | null | undefined,
): boolean {
  if (!inspection || inspection.status !== 'live') return false;
  if (inspection.liveVerified === false) return false;
  return Boolean(inspection.templateId?.trim());
}

const CANONICAL_RAI_CATEGORIES: ReadonlyArray<{
  key: string;
  label: string;
}> = [
  { key: 'HATE_SPEECH', label: 'Hate speech' },
  { key: 'HARASSMENT', label: 'Harassment' },
  { key: 'DANGEROUS', label: 'Dangerous' },
  { key: 'SEXUALLY_EXPLICIT', label: 'Sexually explicit' },
];

const CONFIDENCE_LEVELS = [
  { key: 'LOW_AND_ABOVE', short: 'Low+', detail: 'Strict — flags low confidence and above', bars: 3 },
  { key: 'MEDIUM_AND_ABOVE', short: 'Medium+', detail: 'Balanced — flags medium confidence and above', bars: 2 },
  { key: 'HIGH', short: 'High', detail: 'Focused — flags high confidence matches only', bars: 1 },
] as const;

/** Normalizes Google Cloud Model Armor confidence levels into clean human labels and meter rank. */
export function formatConfidenceLevel(raw: string | null | undefined): {
  label: string;
  detail: string;
  level: 0 | 1 | 2 | 3;
} {
  const norm = (raw ?? '').trim().toUpperCase();
  if (!norm || norm === 'UNSPECIFIED' || norm === 'OFF' || norm === 'DISABLED') {
    return { label: 'Off', detail: 'Not enforced', level: 0 };
  }
  if (norm.includes('LOW')) {
    return { label: 'Low+', detail: 'Strict — flags low confidence and above', level: 3 };
  }
  if (norm.includes('MEDIUM')) {
    return { label: 'Medium+', detail: 'Balanced — flags medium confidence and above', level: 2 };
  }
  if (norm.includes('HIGH')) {
    return { label: 'High', detail: 'Focused — flags high confidence matches only', level: 1 };
  }
  return {
    label: norm
      .toLowerCase()
      .replace(/_/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase()),
    detail: 'Custom threshold',
    level: 2,
  };
}

/** Counts enabled filter families out of the 5 standard Model Armor protections. */
export function countEnabledModelArmorFilters(filters: ModelArmorFilterState): {
  enabled: number;
  total: number;
} {
  let enabled = 0;
  if (filters.piAndJailbreak.enabled) enabled += 1;
  if (filters.sdp.mode !== 'disabled') enabled += 1;
  if (filters.raiFilters.some((f) => f.enabled)) enabled += 1;
  if (filters.maliciousUris.enabled) enabled += 1;
  if (filters.csam.enabled) enabled += 1;
  return { enabled, total: 5 };
}

function shortResourceSegment(path: string | null | undefined): string | null {
  if (!path) return null;
  const trimmed = path.trim();
  if (!trimmed) return null;
  const seg = trimmed.split('/').pop();
  return seg || trimmed;
}

function formatInfoTypeLabel(raw: string): string {
  return raw
    .trim()
    .replace(/^US_/, 'US ')
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b(us|ssn|ip|url|api|iban|credit|cvv|uk|eu|dob|tin|ein)\b/gi, (m) => m.toUpperCase())
    .replace(/^\w/, (c) => c.toUpperCase());
}

function normalizeRaiCategoryKey(raw: string): string {
  const norm = raw.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (norm.includes('HATE')) return 'HATE_SPEECH';
  if (norm.includes('HARASS')) return 'HARASSMENT';
  if (norm.includes('DANGER')) return 'DANGEROUS';
  if (norm.includes('SEX')) return 'SEXUALLY_EXPLICIT';
  return norm;
}

function buildRaiDisplayRows(raiFilters: readonly ModelArmorRaiFilter[]) {
  const byKey = new Map<string, ModelArmorRaiFilter>();
  for (const f of raiFilters) {
    byKey.set(normalizeRaiCategoryKey(f.category), f);
  }
  const rows = CANONICAL_RAI_CATEGORIES.map((cat) => {
    const match = byKey.get(cat.key);
    byKey.delete(cat.key);
    return {
      key: cat.key,
      label: cat.label,
      enabled: match?.enabled ?? false,
      threshold: match?.enabled ? formatConfidenceLevel(match.threshold) : formatConfidenceLevel(null),
    };
  });
  for (const [key, extra] of byKey.entries()) {
    rows.push({
      key,
      label: key
        .toLowerCase()
        .replace(/_/g, ' ')
        .replace(/^\w/, (c) => c.toUpperCase()),
      enabled: extra.enabled,
      threshold: extra.enabled ? formatConfidenceLevel(extra.threshold) : formatConfidenceLevel(null),
    });
  }
  return rows;
}

/** Displays live parsed Google Cloud Model Armor template filters directly inside the console. */
export function ModelArmorFiltersCard({
  inspection,
  loading,
  error,
  protectionOff,
  onRefresh,
}: ModelArmorFiltersCardProps) {
  const isLive = isModelArmorLiveVerified(inspection);
  const issueReason = inspection?.reason?.trim() || inspection?.note?.trim() || null;
  const counts = isLive && inspection ? countEnabledModelArmorFilters(inspection) : null;
  const raiRows = isLive && inspection ? buildRaiDisplayRows(inspection.raiFilters) : [];
  const activeRaiCount = raiRows.filter((r) => r.enabled).length;

  const finding = protectionOff
    ? 'Prompt protection is disabled; template filters are not enforced.'
    : isLive && inspection && counts
      ? `**${counts.enabled} of ${counts.total}** filter groups active on **${inspection.templateId ?? 'configured template'}**${inspection.location ? ` (${inspection.location})` : ''}.`
      : inspection?.status === 'local_dev'
        ? 'Local screening rules active; live Cloud template inspection connects on Cloud Run.'
        : inspection?.status === 'needs_access' || (inspection?.status === 'live' && !isLive)
          ? 'Could not inspect live Model Armor template rules.'
          : inspection?.status === 'unconfigured'
            ? 'Select or enter a Model Armor template above to inspect its filters.'
            : null;

  const piConf = inspection ? formatConfidenceLevel(inspection.piAndJailbreak.confidenceLevel) : null;
  const sdpModeLabel =
    inspection?.sdp.mode === 'inline_mask'
      ? 'Inline masking'
      : inspection?.sdp.mode === 'inspect_only'
        ? 'Inspect only'
        : 'Off';
  const sdpModeTone =
    inspection?.sdp.mode === 'inline_mask'
      ? 'good'
      : inspection?.sdp.mode === 'inspect_only'
        ? 'warn'
        : 'plain';

  const inspectShort = shortResourceSegment(inspection?.sdp.inspectTemplate);
  const deidShort = shortResourceSegment(inspection?.sdp.deidentifyTemplate);
  const visibleInfoTypes = (inspection?.sdp.infoTypes ?? []).slice(0, 8);
  const extraInfoTypes = Math.max(0, (inspection?.sdp.infoTypes.length ?? 0) - visibleInfoTypes.length);

  return (
    <Card
      span={12}
      icon={ShieldCheck}
      tone={
        protectionOff
          ? 'bad'
          : isLive
            ? 'blue'
            : inspection?.status === 'needs_access' || (inspection?.status === 'live' && !isLive)
              ? 'warn'
              : 'plain'
      }
      title="Active Model Armor filters"
      finding={finding}
      info="Live filter configuration read directly from the active Google Cloud Model Armor template, cached for 60 seconds."
      testId="model-armor-filters-card"
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          {isLive && inspection && inspection.latencyMs !== null ? (
            <Chip tone="good">
              Live · {inspection.latencyMs}ms
            </Chip>
          ) : inspection?.status === 'local_dev' ? (
            <Chip tone="plain">Local mode</Chip>
          ) : inspection?.status === 'needs_access' ? (
            <Chip tone="warn">Access needed</Chip>
          ) : inspection?.status === 'live' && !isLive && !protectionOff ? (
            <Chip tone="warn">Not verified</Chip>
          ) : inspection?.status === 'unconfigured' && !protectionOff ? (
            <Chip tone="warn">Not configured</Chip>
          ) : null}
          <RefreshButton
            compact
            loading={loading}
            onClick={onRefresh}
            label="Refresh Model Armor template filters"
            testId="model-armor-filters-refresh"
          />
        </div>
      }
    >
      {error && !inspection ? (
        <LoadError what="Model Armor filters" detail={error} onRetry={onRefresh} />
      ) : loading && !inspection ? (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <Skeleton className="h-[144px] rounded-xl" />
          <Skeleton className="h-[144px] rounded-xl" />
          <Skeleton className="h-[144px] rounded-xl" />
          <Skeleton className="h-[144px] rounded-xl" />
        </div>
      ) : protectionOff ? (
        <div className="rounded-xl border border-line bg-paper/40 py-2">
          <EmptyArt
            size="sm"
            scene="warn"
            title="Prompt protection is off"
            detail="Switch to Mask and block or Monitor only in Prompt protection to screen traffic and inspect active template filters."
          />
        </div>
      ) : !inspection || inspection.status === 'unconfigured' ? (
        <div className="rounded-xl border border-line bg-paper/40 py-2" data-testid="model-armor-state-unconfigured">
          <EmptyArt
            size="sm"
            scene="shield"
            title="No template inspected yet"
            detail={
              issueReason ??
              'Choose an active Model Armor template in Prompt protection to view its live filter configuration here.'
            }
          />
        </div>
      ) : inspection.status === 'local_dev' ? (
        <div className="rounded-xl border border-line bg-paper/40 py-2" data-testid="model-armor-state-local">
          <EmptyArt
            size="sm"
            scene="shield"
            title="Live Google Cloud template inspection unavailable locally"
            detail={
              issueReason ??
              'Running without Google Cloud credentials. Local prompt screening remains active; live Model Armor filter details load automatically on Cloud Run.'
            }
          />
        </div>
      ) : inspection.status === 'needs_access' || !isLive ? (
        <div className="rounded-xl border border-line bg-paper/40 py-2" data-testid="model-armor-state-access">
          <EmptyArt
            size="sm"
            scene="warn"
            title="Could not read Model Armor template"
            detail={
              issueReason ??
              'Verify the console service account has Model Armor Viewer access on the template project.'
            }
            action={
              <button type="button" onClick={onRefresh} className="ledger-btn-secondary">
                Retry inspection
              </button>
            }
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2" data-testid="model-armor-filter-matrix">
          {/* 1. Prompt injection & jailbreak */}
          <section
            className="flex flex-col justify-between gap-3 rounded-xl border border-line bg-paper/50 p-4"
            data-testid="armor-filter-pi"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <IconTile
                  icon={ShieldAlert}
                  size="sm"
                  tone={inspection.piAndJailbreak.enabled ? 'blue' : 'plain'}
                />
                <div>
                  <h3 className="text-small font-semibold text-secondary-ink">
                    Prompt injection &amp; jailbreak
                  </h3>
                  <p className="text-caption text-muted">
                    {inspection.piAndJailbreak.enabled && piConf
                      ? piConf.detail
                      : 'Prompt injection screening is turned off in this template.'}
                  </p>
                </div>
              </div>
              <Chip tone={inspection.piAndJailbreak.enabled ? 'good' : 'plain'}>
                {inspection.piAndJailbreak.enabled ? 'Enabled' : 'Disabled'}
              </Chip>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-caption">
                <span className="text-muted">Detection sensitivity</span>
                <span className="font-mono-tabular font-semibold text-ink">
                  {inspection.piAndJailbreak.enabled && piConf ? piConf.label : 'Off'}
                </span>
              </div>
              <div
                className="grid grid-cols-3 gap-1.5"
                role="img"
                aria-label={`Prompt injection confidence threshold: ${inspection.piAndJailbreak.enabled && piConf ? piConf.label : 'Off'}`}
              >
                {CONFIDENCE_LEVELS.map((tier) => {
                  const active = inspection.piAndJailbreak.enabled && piConf && piConf.level >= tier.bars;
                  const exact = inspection.piAndJailbreak.enabled && piConf && piConf.level === tier.bars;
                  return (
                    <div
                      key={tier.key}
                      className={cn(
                        'rounded-lg border px-2 py-1.5 text-center text-caption transition-colors',
                        exact
                          ? 'border-plot bg-accent-subtle font-semibold text-plot'
                          : active
                            ? 'border-plot/40 bg-accent-subtle/40 font-medium text-ink'
                            : 'border-line bg-card/70 text-muted',
                      )}
                    >
                      {tier.short}
                    </div>
                  );
                })}
              </div>
            </div>
          </section>

          {/* 2. Sensitive data (SDP) */}
          <section
            className="flex flex-col justify-between gap-3 rounded-xl border border-line bg-paper/50 p-4"
            data-testid="armor-filter-sdp"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <IconTile
                  icon={FileLock2}
                  size="sm"
                  tone={inspection.sdp.mode === 'inline_mask' ? 'good' : inspection.sdp.mode === 'inspect_only' ? 'warn' : 'plain'}
                />
                <div>
                  <h3 className="text-small font-semibold text-secondary-ink">
                    Sensitive data (SDP)
                  </h3>
                  <p className="text-caption text-muted">
                    {inspection.sdp.mode === 'inline_mask'
                      ? 'Masks personal data and secrets inline before reaching models.'
                      : inspection.sdp.mode === 'inspect_only'
                        ? 'Detects sensitive entities without inline replacement.'
                        : 'Sensitive data protection is turned off in this template.'}
                  </p>
                </div>
              </div>
              <Chip tone={sdpModeTone}>{sdpModeLabel}</Chip>
            </div>

            <div className="space-y-2">
              {inspectShort || deidShort ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {deidShort ? (
                    <Chip tone="blue" title={inspection.sdp.deidentifyTemplate ?? undefined}>
                      Mask: {deidShort}
                    </Chip>
                  ) : null}
                  {inspectShort ? (
                    <Chip tone="plain" title={inspection.sdp.inspectTemplate ?? undefined}>
                      Inspect: {inspectShort}
                    </Chip>
                  ) : null}
                </div>
              ) : null}

              {visibleInfoTypes.length > 0 ? (
                <div className="space-y-1">
                  <div className="flex flex-wrap gap-1.5">
                    {visibleInfoTypes.map((infoType) => (
                      <span
                        key={infoType}
                        title={infoType}
                        className="inline-flex items-center rounded-md border border-line bg-card px-2 py-0.5 text-caption font-medium text-ink"
                      >
                        {formatInfoTypeLabel(infoType)}
                      </span>
                    ))}
                    {extraInfoTypes > 0 ? (
                      <span className="inline-flex items-center rounded-md bg-well px-2 py-0.5 text-caption text-muted">
                        +{extraInfoTypes} more
                      </span>
                    ) : null}
                  </div>
                  <p className="text-caption text-muted">
                    {inspection.sdp.infoTypesSource === 'dlp_api'
                      ? 'Loaded live from Cloud DLP inspect template.'
                      : 'Observed finding categories from recent prompt inspections.'}
                  </p>
                </div>
              ) : inspection.sdp.mode !== 'disabled' ? (
                <p className="text-caption text-muted">
                  Entity types are managed by the linked DLP template and appear here as findings are recorded.
                </p>
              ) : null}
            </div>
          </section>

          {/* 3. Responsible AI (RAI) */}
          <section
            className="flex flex-col justify-between gap-3 rounded-xl border border-line bg-paper/50 p-4"
            data-testid="armor-filter-rai"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <IconTile icon={Scale} size="sm" tone={activeRaiCount > 0 ? 'blue' : 'plain'} />
                <div>
                  <h3 className="text-small font-semibold text-secondary-ink">
                    Responsible AI (RAI)
                  </h3>
                  <p className="text-caption text-muted">
                    Content safety thresholds across four core harm categories.
                  </p>
                </div>
              </div>
              <Chip tone={activeRaiCount > 0 ? 'blue' : 'plain'}>
                {activeRaiCount} of {raiRows.length} active
              </Chip>
            </div>

            <div className="grid grid-cols-2 gap-2">
              {raiRows.map((row) => (
                <div
                  key={row.key}
                  className="flex items-center justify-between gap-2 rounded-lg border border-line bg-card px-2.5 py-2"
                >
                  <span className="min-w-0 truncate text-caption font-medium text-ink" title={row.label}>
                    {row.label}
                  </span>
                  <Chip
                    tone={
                      !row.enabled
                        ? 'plain'
                        : row.threshold.level >= 3
                          ? 'blue'
                          : row.threshold.level === 2
                            ? 'good'
                            : 'warn'
                    }
                    className="shrink-0"
                  >
                    {row.enabled ? row.threshold.label : 'Off'}
                  </Chip>
                </div>
              ))}
            </div>
          </section>

          {/* 4. Malicious URLs & CSAM */}
          <section
            className="flex flex-col justify-between gap-3 rounded-xl border border-line bg-paper/50 p-4"
            data-testid="armor-filter-uris-csam"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <IconTile
                  icon={Link2Off}
                  size="sm"
                  tone={inspection.maliciousUris.enabled || inspection.csam.enabled ? 'blue' : 'plain'}
                />
                <div>
                  <h3 className="text-small font-semibold text-secondary-ink">
                    Malicious URLs &amp; CSAM
                  </h3>
                  <p className="text-caption text-muted">
                    Link threat screening and child safety enforcement.
                  </p>
                </div>
              </div>
              <Chip
                tone={
                  inspection.maliciousUris.enabled && inspection.csam.enabled
                    ? 'good'
                    : inspection.csam.enabled || inspection.maliciousUris.enabled
                      ? 'blue'
                      : 'plain'
                }
              >
                {[inspection.maliciousUris.enabled, inspection.csam.enabled].filter(Boolean).length} of 2 active
              </Chip>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-card px-3 py-2">
                <div className="min-w-0">
                  <p className="text-caption font-medium text-ink">Malicious URLs</p>
                  {!inspection.maliciousUris.regionSupported ? (
                    <p className="text-caption text-muted">
                      Not supported in {inspection.location ?? 'this region'}.
                    </p>
                  ) : null}
                </div>
                <Chip
                  tone={
                    inspection.maliciousUris.enabled
                      ? 'good'
                      : !inspection.maliciousUris.regionSupported
                        ? 'plain'
                        : 'warn'
                  }
                >
                  {inspection.maliciousUris.enabled
                    ? 'Active'
                    : !inspection.maliciousUris.regionSupported
                      ? 'Regional limit'
                      : 'Off'}
                </Chip>
              </div>

              <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-card px-3 py-2">
                <p className="text-caption font-medium text-ink">CSAM safety filter</p>
                <Chip tone={inspection.csam.enabled ? 'good' : 'warn'}>
                  {inspection.csam.enabled ? 'Active' : 'Off'}
                </Chip>
              </div>
            </div>
          </section>
        </div>
      )}
    </Card>
  );
}
