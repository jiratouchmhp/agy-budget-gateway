import { useMemo, useState, type ReactNode } from 'react';
import {
  ArrowDownRight,
  ArrowRight,
  Ban,
  Check,
  ChevronRight,
  CircleSlash,
  Coins,
  Gauge,
  History,
  RotateCcw,
  Search,
  ShieldX,
  Timer,
  TriangleAlert,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  describeMyRequests,
  formatBlockReason,
  formatClientSurfaceLabel,
  normalizeClientSurface,
  type BlockCategory,
  type PersonalRecentRequestItem,
  type UserRole,
} from '@agy/shared';
import type { PortalMeResponse } from '../../api/client';
import { fill, type PortalCopy } from '../../i18n/portalCopy';
import { formatLatency, formatTokens, formatUsdSubtitle } from '../../utils/format';
import { inferVendorFromModel } from '../icons/BrandIcons';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { Legend, SplitBar } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { colorFor } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { VendorMark } from '../ui/Face';
import { Segmented } from '../ui/KpiTabs';
import { FactList } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import { TONE_FILL, type Tone } from '../ui/tones';
import { getPortalDeepDiveCopy } from './deepDiveCopy';
import type { MyFormat } from './format';

export type RequestOutcome = 'answered' | 'cheaper' | 'stopped' | 'blocked' | 'failed';
export type RequestOutcomeFilter = 'all' | 'answered' | 'downgraded' | 'stopped';

export type RequestItem = PersonalRecentRequestItem & {
  httpStatus?: number | null;
  errorCode?: string | null;
  triggeredScope?: string | null;
  blockCategory?: BlockCategory | null;
  blockReasonLabel?: string | null;
  modelArmorVerdict?: string | null;
};

export interface ClassifiedRequest {
  req: RequestItem;
  result: RequestOutcome;
}

export interface RequestOutcomeDisplay {
  label: string;
  tone: Tone;
  icon: LucideIcon;
  category?: BlockCategory;
}

/** Resolves the honest, exact badge label, tone, and icon for any request row or detail view. */
export function resolveRequestOutcomeDisplay(
  req: RequestItem,
  result: RequestOutcome,
  tp: PortalCopy['portal'],
): RequestOutcomeDisplay {
  if (result === 'answered') {
    return { label: tp.resultAnswered, ...LOOK.answered };
  }
  if (result === 'cheaper') {
    return { label: tp.resultCheaperModel, ...LOOK.cheaper };
  }

  const hasExactSignal = Boolean(
    req.blockReasonLabel ||
      req.blockCategory ||
      (req.errorCode && req.errorCode.trim()) ||
      (req.triggeredScope && req.triggeredScope.trim()) ||
      (typeof req.httpStatus === 'number' && req.httpStatus >= 400),
  );

  if (hasExactSignal) {
    const computed = formatBlockReason({
      errorCode: req.errorCode,
      triggeredScope: req.triggeredScope,
      httpStatus: req.httpStatus,
      budgetAction: req.budgetAction,
    });
    const category = req.blockCategory ?? computed.category;
    const label = req.blockReasonLabel?.trim() || computed.label;
    if (category === 'rate_limit') {
      return { label, tone: 'warn', icon: Timer, category };
    }
    if (category === 'guardrail') {
      return { label, tone: 'bad', icon: ShieldX, category };
    }
    if (category === 'model_policy' || category === 'tool_policy') {
      return { label, tone: 'warn', icon: Ban, category };
    }
    if (category === 'system') {
      return { label, tone: 'plain', icon: TriangleAlert, category };
    }
    return { label, tone: 'bad', icon: CircleSlash, category };
  }

  const fallbackLabels: Record<RequestOutcome, string> = {
    answered: tp.resultAnswered,
    cheaper: tp.resultCheaperModel,
    stopped: tp.resultStoppedAtCap,
    blocked: tp.resultBlockedArmor,
    failed: tp.resultFailed,
  };
  return { label: fallbackLabels[result], ...LOOK[result] };
}

const LOOK: Record<RequestOutcome, { icon: LucideIcon; tone: Tone; color: string }> = {
  answered: { icon: Check, tone: 'good', color: 'var(--viz-1)' },
  cheaper: { icon: ArrowDownRight, tone: 'hot', color: TONE_FILL.hot },
  stopped: { icon: CircleSlash, tone: 'bad', color: TONE_FILL.bad },
  blocked: { icon: ShieldX, tone: 'bad', color: 'var(--viz-3)' },
  failed: { icon: TriangleAlert, tone: 'plain', color: TONE_FILL.plain },
};
const ORDER = Object.keys(LOOK) as RequestOutcome[];
const FIRST = 6;
const MOST = 20;

/**
 * Only non-developer roles may query `GET /api/v1/logs/traces/:traceId`.
 * Developers get an inline breakdown drawer so they never trigger an HTTP 403.
 */
export function canInspectLiveTrace(role: UserRole | null | undefined): boolean {
  return (
    role === 'org_admin' ||
    role === 'bu_admin' ||
    role === 'team_manager' ||
    role === 'finops_viewer' ||
    role === 'security_auditor'
  );
}

export function classifyRequestOutcome(req: RequestItem): RequestOutcome {
  const error = (req.errorCode ?? '').toUpperCase();
  const action = String(req.budgetAction ?? '').toLowerCase();
  const status = req.httpStatus ?? null;
  if (
    req.blockCategory === 'guardrail' ||
    (req.modelArmorVerdict ?? '').toUpperCase() === 'BLOCKED' ||
    status === 400 ||
    /MODEL_ARMOR|PROMPT_BLOCKED|CONTENT_BLOCKED/.test(error)
  ) {
    return 'blocked';
  }
  if (
    req.blockCategory === 'system' ||
    (status !== null && status >= 500) ||
    action === 'failed' ||
    action === 'error' ||
    /FAILED|UPSTREAM_ERROR/.test(error)
  ) {
    return 'failed';
  }
  if (
    req.blockCategory === 'budget' ||
    req.blockCategory === 'rate_limit' ||
    req.blockCategory === 'model_policy' ||
    req.blockCategory === 'tool_policy' ||
    action === 'blocked' ||
    status === 429 ||
    status === 403
  ) {
    return 'stopped';
  }
  if (action === 'downgraded' || (req.servedModel && req.requestedModel && req.servedModel !== req.requestedModel)) {
    return 'cheaper';
  }
  return 'answered';
}

/** Names of the models on this page, by id. */
export function modelNames(me: PortalMeResponse): ReadonlyMap<string, string> {
  return new Map(
    [...(me.effectiveAllowedModels ?? []), ...(me.coaching?.topModels ?? [])].map((m) => [
      m.modelId.toLowerCase(),
      m.displayName,
    ]),
  );
}

function modelName(id: string, names: ReadonlyMap<string, string>): string {
  if (!id) return '—';
  return (
    names.get(id.toLowerCase()) ??
    id
      .replace(/^vertex_ai\//, '')
      .split(/[-_]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ')
  );
}

function formatErrorCodeLabel(code: string): string {
  const cleaned = code.trim();
  if (!cleaned) return '—';
  const words = cleaned
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : cleaned;
}

/** Matches a classified request against the compact filter bar (`search`, `model`, `outcome`). */
export function filterRecentRequests(
  items: readonly ClassifiedRequest[],
  filters: {
    query: string;
    modelId: string;
    outcome: RequestOutcomeFilter;
  },
  names: ReadonlyMap<string, string>,
): ClassifiedRequest[] {
  const q = filters.query.trim().toLowerCase();
  const targetModel = filters.modelId.trim().toLowerCase();

  return items.filter(({ req, result }) => {
    if (filters.outcome === 'answered' && result !== 'answered') return false;
    if (filters.outcome === 'downgraded' && result !== 'cheaper') return false;
    if (filters.outcome === 'stopped' && result !== 'stopped' && result !== 'blocked') return false;

    if (targetModel) {
      const servedKey = (req.servedModel || req.requestedModel || '').toLowerCase();
      const askedKey = (req.requestedModel || '').toLowerCase();
      if (servedKey !== targetModel && askedKey !== targetModel) return false;
    }

    if (q) {
      const served = modelName(req.servedModel || req.requestedModel, names).toLowerCase();
      const asked = modelName(req.requestedModel, names).toLowerCase();
      const surface = req.clientSurface ? formatClientSurfaceLabel(req.clientSurface).toLowerCase() : '';
      const hay = [
        served,
        asked,
        req.servedModel,
        req.requestedModel,
        req.clientSurface,
        surface,
        req.requestId,
        req.traceId,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }

    return true;
  });
}

/** Inner request breakdown content used inside the inline drawer for developers. */
export function RequestDetailContent({
  item,
  names,
  copy,
  format,
}: {
  item: ClassifiedRequest;
  names: ReadonlyMap<string, string>;
  copy: PortalCopy;
  format: MyFormat;
}) {
  const tp = copy.portal;
  const dc = getPortalDeepDiveCopy(format.locale).requests;
  const { req, result } = item;
  const display = resolveRequestOutcomeDisplay(req, result, tp);
  const { icon: outcomeIcon, tone, label: outcomeLabel } = display;
  const served = modelName(req.servedModel || req.requestedModel, names);
  const asked = modelName(req.requestedModel, names);
  const wasDowngraded = result === 'cheaper' && Boolean(req.requestedModel) && asked !== served;

  const inputTokens = Math.max(0, req.inputTokens ?? 0);
  const cachedTokens = Math.min(inputTokens, Math.max(0, req.cachedInputTokens ?? 0));
  const uncachedInputTokens = Math.max(0, inputTokens - cachedTokens);
  const outputTokens = Math.max(0, req.outputTokens ?? 0);
  const thinkingTokens = Math.max(0, req.thinkingTokens ?? 0);
  const totalTokens = inputTokens + outputTokens + thinkingTokens;
  const cacheHitPct = inputTokens > 0 ? (cachedTokens / inputTokens) * 100 : null;

  const tokenParts = [
    {
      id: 'uncached',
      label: tp.tokenUncachedInput,
      value: uncachedInputTokens,
      color: colorFor('kind', 'input'),
      display: formatTokens(uncachedInputTokens),
    },
    {
      id: 'cached',
      label: tp.tokenCachedInput,
      value: cachedTokens,
      color: colorFor('kind', 'cached'),
      display: formatTokens(cachedTokens),
    },
    {
      id: 'output',
      label: tp.tokenOutput,
      value: outputTokens,
      color: colorFor('kind', 'output'),
      display: formatTokens(outputTokens),
    },
    {
      id: 'reasoning',
      label: tp.tokenReasoning,
      value: thinkingTokens,
      color: colorFor('kind', 'thinking'),
      display: formatTokens(thinkingTokens),
    },
  ].filter((p) => p.value > 0);

  const surfaceLabel = req.clientSurface
    ? (tp.surfaces[normalizeClientSurface(req.clientSurface)] ?? formatClientSurfaceLabel(req.clientSurface))
    : '—';

  const speedText =
    typeof req.tokensPerSec === 'number' && Number.isFinite(req.tokensPerSec) && req.tokensPerSec > 0
      ? `${req.tokensPerSec.toFixed(1)} ${dc.tokPerSecUnit}`
      : '—';

  const safetyVerdictValue = req.modelArmorVerdict
    ? (dc.safetyVerdicts[req.modelArmorVerdict.toUpperCase() as keyof typeof dc.safetyVerdicts] ??
      formatErrorCodeLabel(req.modelArmorVerdict))
    : null;

  const facts: Array<{ label: string; value: ReactNode }> = [
    { label: dc.resultLabel, value: outcomeLabel },
    { label: dc.requestedLabel, value: asked },
    ...(wasDowngraded ? [{ label: dc.servedLabel, value: served }] : []),
    { label: dc.surfaceLabel, value: surfaceLabel },
    { label: tp.tokenUncachedInput, value: formatTokens(uncachedInputTokens) },
    { label: tp.tokenCachedInput, value: formatTokens(cachedTokens) },
    ...(cacheHitPct !== null ? [{ label: dc.cacheRateLabel, value: format.percent(cacheHitPct) }] : []),
    { label: tp.tokenOutput, value: formatTokens(outputTokens) },
    ...(thinkingTokens > 0 ? [{ label: tp.tokenReasoning, value: formatTokens(thinkingTokens) }] : []),
    { label: dc.totalTokensLabel, value: formatTokens(totalTokens) },
    ...(typeof req.httpStatus === 'number' ? [{ label: dc.httpStatusLabel, value: String(req.httpStatus) }] : []),
    ...(safetyVerdictValue ? [{ label: dc.safetyVerdictLabel, value: safetyVerdictValue }] : []),
    ...(req.errorCode
      ? [
          {
            label: dc.errorCodeLabel,
            value: (
              <span title={req.errorCode}>{formatErrorCodeLabel(req.errorCode)}</span>
            ),
          },
        ]
      : []),
    ...(req.requestId
      ? [
          {
            label: dc.requestIdLabel,
            value: (
              <span className="inline-block max-w-[240px] truncate align-bottom font-code text-small font-medium" title={req.requestId}>
                {req.requestId}
              </span>
            ),
          },
        ]
      : []),
    ...(req.traceId
      ? [
          {
            label: dc.traceIdLabel,
            value: (
              <span className="inline-block max-w-[240px] truncate align-bottom font-code text-small font-medium" title={req.traceId}>
                {req.traceId}
              </span>
            ),
          },
        ]
      : []),
  ];

  return (
    <div data-testid="portal-request-detail-content" className="space-y-5">
      <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-line bg-paper p-3.5">
        <VendorMark provider={inferVendorFromModel(req.servedModel || req.requestedModel)} size={32} />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-x-1.5 text-body font-semibold text-secondary-ink">
            {wasDowngraded ? (
              <>
                <s className="font-normal text-muted">{asked}</s>
                <ArrowRight aria-hidden="true" className="size-3.5 text-muted" strokeWidth={1.75} />
              </>
            ) : null}
            <span>{served}</span>
          </p>
          <p className="text-caption text-muted">{surfaceLabel}</p>
        </div>
        <Chip tone={tone} icon={outcomeIcon}>
          {outcomeLabel}
        </Chip>
      </div>

      {wasDowngraded ? (
        <p className="rounded-xl border border-status-downgraded-border bg-hot-soft/60 px-3.5 py-2.5 text-small text-hot">
          {dc.downgradedNote}
        </p>
      ) : null}

      <dl className="grid grid-cols-3 gap-2.5">
        {[
          {
            icon: Coins,
            label: dc.metricCost,
            value: format.money(req.costUsd),
            title: formatUsdSubtitle(req.costUsd, 4) ?? undefined,
          },
          {
            icon: Timer,
            label: dc.metricLatency,
            value: req.latencyMs > 0 ? formatLatency(req.latencyMs) : '—',
          },
          {
            icon: Gauge,
            label: dc.metricSpeed,
            value: speedText,
          },
        ].map((metric) => (
          <div
            key={metric.label}
            title={metric.title}
            className="flex min-w-0 items-center gap-2.5 rounded-2xl border border-line bg-card p-3 shadow-[var(--elevation-card)]"
          >
            <IconTile icon={metric.icon} className="max-sm:hidden" />
            <div className="min-w-0">
              <dt className="text-caption text-mid">{metric.label}</dt>
              <dd className="truncate font-mono-tabular text-body font-semibold text-secondary-ink">
                {metric.value}
              </dd>
            </div>
          </div>
        ))}
      </dl>

      <section
        aria-label={dc.tokensHeading}
        className="rounded-2xl border border-line bg-card p-4 shadow-[var(--elevation-card)]"
      >
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-body font-semibold text-secondary-ink">{dc.tokensHeading}</h3>
          {cacheHitPct !== null ? (
            <Chip tone={cacheHitPct >= 50 ? 'good' : 'blue'}>
              {dc.cacheRateLabel} {format.percent(cacheHitPct)}
            </Chip>
          ) : null}
        </div>
        {tokenParts.length > 0 ? (
          <>
            <SplitBar height={18} label={dc.tokensHeading} parts={tokenParts} />
            <Legend className="mt-3" items={tokenParts} />
          </>
        ) : (
          <p className="text-small text-muted">{dc.noTokensRecorded}</p>
        )}
      </section>

      <FactList items={facts} />
    </div>
  );
}

/** Rich inline breakdown drawer used for developers (zero 403) and requests without a trace ID. */
export function PersonalRequestDetailDrawer({
  item,
  names,
  copy,
  format,
  onClose,
}: {
  item: ClassifiedRequest | null;
  names: ReadonlyMap<string, string>;
  copy: PortalCopy;
  format: MyFormat;
  onClose: () => void;
}) {
  const dc = getPortalDeepDiveCopy(format.locale).requests;
  if (!item) {
    return (
      <SlideOverDrawer open={false} onClose={onClose} title={dc.drawerTitle}>
        {null}
      </SlideOverDrawer>
    );
  }

  const served = modelName(item.req.servedModel || item.req.requestedModel, names);
  return (
    <SlideOverDrawer
      open
      onClose={onClose}
      title={dc.drawerTitle}
      subtitle={`${format.time(item.req.timestamp)} · ${served}`}
      widthClass="max-w-xl"
      testId="portal-request-detail-drawer"
      footer={
        <button type="button" onClick={onClose} className="ledger-btn-secondary">
          {copy.common.close}
        </button>
      }
    >
      <RequestDetailContent item={item} names={names} copy={copy} format={format} />
    </SlideOverDrawer>
  );
}

/** What happened to the latest requests: first as one bar, then filterable and inspectable one by one. */
export function RecentRequestsCard({
  requests,
  names,
  role,
  copy,
  format,
}: {
  requests: readonly RequestItem[];
  names: ReadonlyMap<string, string>;
  role?: UserRole | null;
  copy: PortalCopy;
  format: MyFormat;
}) {
  const tp = copy.portal;
  const dc = getPortalDeepDiveCopy(format.locale).requests;
  const [all, setAll] = useState(false);
  const [query, setQuery] = useState('');
  const [modelFilter, setModelFilter] = useState('');
  const [outcomeFilter, setOutcomeFilter] = useState<RequestOutcomeFilter>('all');
  const [selected, setSelected] = useState<ClassifiedRequest | null>(null);

  const latest = useMemo(
    () => requests.slice(0, MOST).map((req) => ({ req, result: classifyRequestOutcome(req) })),
    [requests],
  );

  const count = (r: RequestOutcome) => latest.filter((x) => x.result === r).length;
  const labels: Record<RequestOutcome, string> = {
    answered: tp.resultAnswered,
    cheaper: tp.resultCheaperModel,
    stopped: tp.resultStoppedAtCap,
    blocked: tp.resultBlockedArmor,
    failed: tp.resultFailed,
  };
  const parts = ORDER.map((r) => ({
    id: r,
    label: labels[r],
    value: count(r),
    color: LOOK[r].color,
    display: String(count(r)),
  })).filter((p) => p.value > 0);

  const modelOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const { req } of latest) {
      const id = (req.servedModel || req.requestedModel || '').trim();
      if (!id) continue;
      const key = id.toLowerCase();
      if (!map.has(key)) map.set(key, modelName(id, names));
    }
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [latest, names]);

  const activeModelFilter = modelOptions.some(([id]) => id === modelFilter) ? modelFilter : '';
  const filtersActive = Boolean(query.trim() || activeModelFilter || outcomeFilter !== 'all');
  const filtered = useMemo(
    () => filterRecentRequests(latest, { query, modelId: activeModelFilter, outcome: outcomeFilter }, names),
    [latest, query, activeModelFilter, outcomeFilter, names],
  );
  const visible = filtersActive || all ? filtered : filtered.slice(0, FIRST);

  const allowLiveTrace = canInspectLiveTrace(role);
  const openLiveTrace = Boolean(selected && allowLiveTrace && selected.req.traceId?.trim());
  const openInlineDetail = Boolean(selected && !openLiveTrace);

  function resetFilters() {
    setQuery('');
    setModelFilter('');
    setOutcomeFilter('all');
  }

  return (
    <Card
      span={12}
      flush
      icon={History}
      title={tp.recentRequestsTitle}
      info={tp.recentRequestsSubtitle}
      testId="portal-recent-requests"
      finding={describeMyRequests(
        {
          total: latest.length,
          stopped: count('stopped'),
          blocked: count('blocked'),
          failed: count('failed'),
          cheaper: count('cheaper'),
          requests: latest.map((x) => x.req),
        },
        format.locale,
      )}
      action={
        !filtersActive && latest.length > FIRST ? (
          <button
            type="button"
            data-testid="portal-requests-toggle"
            onClick={() => setAll((v) => !v)}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            {all ? tp.showFewerRequests : `${tp.showMoreRequests} (${latest.length})`}
          </button>
        ) : null
      }
    >
      {latest.length === 0 ? (
        <EmptyArt scene="list" title={tp.recentRequestsEmptyTitle} detail={tp.recentRequestsEmptyBody} />
      ) : (
        <>
          <div className="space-y-3 px-[18px] pb-4">
            <div className="space-y-2.5">
              <SplitBar parts={parts} label={tp.resultsAria} />
              <Legend items={parts} />
            </div>

            <div
              data-testid="portal-requests-filter-bar"
              className="flex flex-wrap items-center gap-2 border-t border-line pt-3"
            >
              <div className="relative min-w-[200px] flex-1 sm:max-w-[260px]">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <input
                  type="text"
                  data-testid="portal-requests-search"
                  aria-label={dc.searchAria}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={dc.searchPlaceholder}
                  className="preline-search-soft h-9 w-full py-1 pr-8 pl-8 text-small"
                />
                {query ? (
                  <button
                    type="button"
                    aria-label={copy.common.clearSearch}
                    onClick={() => setQuery('')}
                    className="absolute top-1/2 right-1 grid size-7 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                ) : null}
              </div>

              {modelOptions.length > 1 ? (
                <select
                  data-testid="portal-requests-model-filter"
                  aria-label={dc.modelFilterAria}
                  value={activeModelFilter}
                  onChange={(e) => setModelFilter(e.target.value)}
                  className="ledger-input h-9 w-auto min-w-[150px] py-1 pr-8 pl-2.5 text-small"
                >
                  <option value="">{dc.allModels}</option>
                  {modelOptions.map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              ) : null}

              <Segmented
                label={dc.outcomeFilterAria}
                testId="portal-requests-outcome-filter"
                value={outcomeFilter}
                onChange={setOutcomeFilter}
                options={[
                  { id: 'all', label: dc.outcomeAll, count: latest.length, testId: 'portal-outcome-all' },
                  { id: 'answered', label: dc.outcomeAnswered, count: count('answered'), testId: 'portal-outcome-answered' },
                  { id: 'downgraded', label: dc.outcomeDowngraded, count: count('cheaper'), testId: 'portal-outcome-downgraded' },
                  {
                    id: 'stopped',
                    label: dc.outcomeStopped,
                    count: count('stopped') + count('blocked'),
                    testId: 'portal-outcome-stopped',
                  },
                ]}
              />

              {filtersActive ? (
                <div className="ml-auto flex items-center gap-2">
                  <span className="font-mono-tabular text-caption text-muted">
                    {fill(dc.showingOf, { shown: filtered.length, total: latest.length })}
                  </span>
                  <button
                    type="button"
                    data-testid="portal-requests-reset-filters"
                    onClick={resetFilters}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    <RotateCcw className="size-3" strokeWidth={1.75} aria-hidden="true" />
                    {dc.resetFilters}
                  </button>
                </div>
              ) : null}
            </div>
          </div>

          {visible.length === 0 ? (
            <div className="border-t border-line px-[18px] py-6">
              <EmptyArt
                size="sm"
                scene="list"
                title={dc.filteredEmptyTitle}
                detail={dc.filteredEmptyDetail}
                action={
                  <button type="button" onClick={resetFilters} className="ledger-btn-secondary ledger-btn-sm">
                    {dc.resetFilters}
                  </button>
                }
              />
            </div>
          ) : (
            <Table bare label={tp.recentRequestsTitle} minWidth={780}>
              <thead>
                <tr>
                  <Th>{tp.colTime}</Th>
                  <Th>{tp.colModel}</Th>
                  <Th>{tp.colResult}</Th>
                  <Th align="right">{tp.colIn}</Th>
                  <Th align="right">{tp.colOut}</Th>
                  <Th align="right">{tp.colCached}</Th>
                  <Th align="right">{tp.colCost}</Th>
                  <Th align="right">{tp.colLatency}</Th>
                  <Th align="right" className="w-10">
                    <span className="sr-only">{dc.inspectRowAria}</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {visible.map((item, i) => {
                  const { req, result } = item;
                  const served = modelName(req.servedModel || req.requestedModel, names);
                  const asked = modelName(req.requestedModel, names);
                  const display = resolveRequestOutcomeDisplay(req, result, tp);
                  const isSelected = selected?.req === req;
                  return (
                    <tr
                      key={`${req.traceId || req.requestId || req.timestamp}-${i}`}
                      data-testid="portal-recent-request-row"
                      data-selected={isSelected ? 'true' : undefined}
                      onClick={() => setSelected(item)}
                      className="cursor-pointer"
                    >
                      <td className="font-mono-tabular text-small whitespace-nowrap text-mid">
                        {format.time(req.timestamp)}
                      </td>
                      <td>
                        <div className="flex items-center gap-2.5">
                          <VendorMark provider={inferVendorFromModel(req.servedModel || req.requestedModel)} size={26} />
                          <div className="min-w-0">
                            <p className="flex flex-wrap items-center gap-x-1.5 text-body font-medium whitespace-nowrap text-ink">
                              {result === 'cheaper' && asked !== served ? (
                                <>
                                  <s className="font-normal text-muted">{asked}</s>
                                  <ArrowRight aria-hidden="true" className="size-3.5 text-muted" strokeWidth={1.75} />
                                </>
                              ) : null}
                              {served}
                            </p>
                            {req.clientSurface ? (
                              <p className="text-caption text-muted">
                                {tp.surfaces[normalizeClientSurface(req.clientSurface)] ??
                                  formatClientSurfaceLabel(req.clientSurface)}
                              </p>
                            ) : null}
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap">
                        <Chip tone={display.tone} icon={display.icon}>
                          {display.label}
                        </Chip>
                      </td>
                      <td className="text-right font-mono-tabular text-small text-ink">
                        {formatTokens(req.inputTokens)}
                      </td>
                      <td className="text-right font-mono-tabular text-small text-ink">
                        {formatTokens(req.outputTokens)}
                      </td>
                      <td className="text-right font-mono-tabular text-small text-mid">
                        {formatTokens(req.cachedInputTokens)}
                      </td>
                      <td
                        title={formatUsdSubtitle(req.costUsd, 4) ?? undefined}
                        className="text-right font-mono-tabular font-semibold whitespace-nowrap text-ink"
                      >
                        {format.money(req.costUsd)}
                      </td>
                      <td className="text-right font-mono-tabular text-small whitespace-nowrap text-mid">
                        {req.latencyMs > 0 ? formatLatency(req.latencyMs) : '—'}
                      </td>
                      <td className="text-right">
                        <button
                          type="button"
                          data-testid="portal-request-inspect-btn"
                          aria-label={`${dc.inspectRowAria}: ${served}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelected(item);
                          }}
                          className="grid size-7 place-items-center rounded-lg text-muted transition-colors hover:bg-well hover:text-ink"
                        >
                          <ChevronRight className="size-4" strokeWidth={1.75} aria-hidden="true" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </>
      )}

      {openLiveTrace && selected ? (
        <TraceWaterfallDrawer traceId={selected.req.traceId} onClose={() => setSelected(null)} />
      ) : null}

      {openInlineDetail ? (
        <PersonalRequestDetailDrawer
          item={selected}
          names={names}
          copy={copy}
          format={format}
          onClose={() => setSelected(null)}
        />
      ) : null}
    </Card>
  );
}
