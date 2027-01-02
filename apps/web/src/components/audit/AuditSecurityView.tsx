import { useMemo, useState } from 'react';
import {
  countOf,
  describeFindingKinds,
  describeRecordDays,
  formatClientSurfaceLabel,
  normalizeClientSurface,
  pickPrimarySecurityFindingCode,
  type ModelArmorVerdict,
  type ModelCatalogEntry,
  type SocAuditEvent,
  type SocCaseTriage,
  type SocTriageStatus,
} from '@agy/shared';
import { Clock, Fingerprint, Grid2x2, ScrollText } from 'lucide-react';
import {
  ApiError,
  enforceSocRetention,
  exportSocAuditUrl,
  getSocLogsPage,
  type SocAuditLookupHints,
} from '../../api/client';
import { getSeries } from '../../api/series';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { downloadExportFile } from '../costs/costsUtils';
import { ExportErrorBanner } from '../costs/parts';
import { PaginationBar } from '../PaginationBar';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { BarList, Legend, SplitBar } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { EmptyArt } from '../ui/EmptyArt';
import { MenuButton, type MenuItem } from '../ui/Menu';
import { LoadError, Skeleton } from '../ui/Page';
import { SearchBox } from '../ui/SearchBox';
import { useLoad } from '../ui/useLoad';
import { MatrixHeatmap, type MatrixAxisItem, type MatrixCell } from '../viz';
import { AuditTopRow, DateRangeInputs, FilterRow, FilterSelect, RefreshButton, UnitFilter } from './AuditControls';
import { DayChartCard } from './DayChartCard';
import { SecurityFindingDrawer } from './SecurityFindingDrawer';
import { Timeline, TimelineRow, TimelineSkeleton } from './Timeline';
import {
  buildModelNameMap,
  customAuditWindow,
  dayOf,
  nameFromEmail,
  resolveFriendlyModelName,
  seriesWindowParams,
} from './auditUtils';
import {
  TRIAGE_OPTIONS,
  auditOriginBadges,
  describeFindingEvent,
  isSyntheticAuditEvent,
  kindOf,
  triageLabel,
} from './securityText';
import { useAuditFilters, usePage, useUnitOptions } from './useAuditFilters';

const HIDDEN_COLOR = 'var(--viz-3)';
const BLOCKED_COLOR = 'var(--bad-fill)';
const ANALYTICS_SAMPLE_LIMIT = 500;
const MAX_HEATMAP_BUS = 10;
const MAX_HEATMAP_CATEGORIES = 6;

type SocAuditEventWithSurface = SocAuditEvent & { clientSurface?: string | null };

/** Display label for client apps in Audit views, disambiguating `codex-vscode` from `codex-cli`. */
export function formatAuditClientSurface(raw: string | null | undefined): string {
  const normalized = normalizeClientSurface(raw);
  if (normalized === 'codex-vscode') return 'Codex (VS Code)';
  return formatClientSurfaceLabel(raw);
}

/** Client app filter options offered on Security findings. */
export const AUDIT_APP_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '', label: 'All apps' },
  { value: 'antigravity', label: 'Antigravity' },
  { value: 'antigravity-ide', label: 'Antigravity IDE' },
  { value: 'antigravity-cli', label: 'Antigravity CLI' },
  { value: 'copilot-vscode', label: 'GitHub Copilot' },
  { value: 'copilot-cli', label: 'GitHub Copilot CLI' },
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'codex-cli', label: 'Codex CLI' },
  { value: 'codex-vscode', label: 'Codex (VS Code)' },
  { value: 'vscode', label: 'VS Code' },
  { value: 'jetbrains', label: 'JetBrains' },
];

function readEventClientSurface(event: SocAuditEvent): string | null {
  const raw = (event as SocAuditEventWithSurface).clientSurface;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const parseVerdict = (raw: string): ModelArmorVerdict | undefined => {
  const upper = raw.toUpperCase();
  return upper === 'BLOCKED' || upper === 'MASKED' || upper === 'PASS' ? upper : undefined;
};
const parseTriage = (raw: string): SocTriageStatus | undefined => TRIAGE_OPTIONS.find((o) => o.value === raw)?.value;

export interface BuFindingMatrixData {
  rows: MatrixAxisItem[];
  cols: MatrixAxisItem[];
  cells: MatrixCell[];
  totalFindings: number;
}

export interface SocTriageMetrics {
  totalCases: number;
  openCount: number;
  triagedCount: number;
  investigatingCount: number;
  resolvedCount: number;
  dismissedCount: number;
  reviewedCount: number;
  medianReviewHours: number | null;
  within24hPct: number | null;
  agingBuckets: Array<{
    id: string;
    label: string;
    count: number;
    color: string;
  }>;
}

const isSecurityFinding = (e: SocAuditEvent): boolean =>
  e.modelArmorVerdict === 'BLOCKED' ||
  e.modelArmorVerdict === 'MASKED' ||
  e.detectedFindings.length > 0;

/** Builds a BU × Finding Category risk heatmap matrix from real SOC events. */
export function buildBuFindingMatrix(
  events: readonly SocAuditEvent[],
  buNameById: ReadonlyMap<string, string>,
): BuFindingMatrixData {
  const findings = events.filter((e) => !isSyntheticAuditEvent(e) && isSecurityFinding(e));
  if (findings.length === 0) {
    return { rows: [], cols: [], cells: [], totalFindings: 0 };
  }

  const buTotals = new Map<string, { total: number; blocked: number }>();
  const catTotals = new Map<string, number>();
  const cellCounts = new Map<string, { total: number; blocked: number; masked: number }>();

  for (const e of findings) {
    const buKey = e.buId?.trim() || 'unassigned';
    const catCode = pickPrimarySecurityFindingCode(e.detectedFindings, e.modelArmorVerdict);
    const isBlocked = e.modelArmorVerdict === 'BLOCKED';

    const buStat = buTotals.get(buKey) ?? { total: 0, blocked: 0 };
    buStat.total += 1;
    if (isBlocked) buStat.blocked += 1;
    buTotals.set(buKey, buStat);

    catTotals.set(catCode, (catTotals.get(catCode) ?? 0) + 1);

    const cellKey = `${buKey}\u0000${catCode}`;
    const cell = cellCounts.get(cellKey) ?? { total: 0, blocked: 0, masked: 0 };
    cell.total += 1;
    if (isBlocked) cell.blocked += 1;
    else cell.masked += 1;
    cellCounts.set(cellKey, cell);
  }

  const topBus = [...buTotals.entries()]
    .sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0]))
    .slice(0, MAX_HEATMAP_BUS);

  const sortedCats = [...catTotals.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const keptCats =
    sortedCats.length > MAX_HEATMAP_CATEGORIES
      ? sortedCats.slice(0, MAX_HEATMAP_CATEGORIES - 1).map(([code]) => code)
      : sortedCats.map(([code]) => code);
  const keptSet = new Set(keptCats);
  const hasOther = sortedCats.length > keptCats.length;

  const rows: MatrixAxisItem[] = topBus.map(([buKey, stat]) => ({
    key: buKey,
    label: buKey === 'unassigned' ? 'Unassigned' : (buNameById.get(buKey) ?? buKey),
    subtitle: stat.blocked > 0 ? `${stat.blocked.toLocaleString('en-US')} blocked` : undefined,
  }));

  const cols: MatrixAxisItem[] = [
    ...keptCats.map((code) => ({ key: code, label: kindOf(code).label })),
    ...(hasOther ? [{ key: '__OTHER__', label: 'Other' }] : []),
  ];

  const cells: MatrixCell[] = [];
  for (const row of rows) {
    for (const col of cols) {
      if (col.key === '__OTHER__') {
        let total = 0;
        let blocked = 0;
        let masked = 0;
        for (const [code] of sortedCats) {
          if (keptSet.has(code)) continue;
          const entry = cellCounts.get(`${row.key}\u0000${code}`);
          if (entry) {
            total += entry.total;
            blocked += entry.blocked;
            masked += entry.masked;
          }
        }
        cells.push({
          rowKey: row.key,
          colKey: col.key,
          value: total,
          meta: [
            { label: 'Blocked', value: blocked.toLocaleString('en-US') },
            { label: 'Masked', value: masked.toLocaleString('en-US') },
          ],
        });
      } else {
        const entry = cellCounts.get(`${row.key}\u0000${col.key}`);
        const total = entry?.total ?? 0;
        cells.push({
          rowKey: row.key,
          colKey: col.key,
          value: total,
          meta: [
            { label: 'Blocked', value: (entry?.blocked ?? 0).toLocaleString('en-US') },
            { label: 'Masked', value: (entry?.masked ?? 0).toLocaleString('en-US') },
          ],
        });
      }
    }
  }

  return { rows, cols, cells, totalFindings: findings.length };
}

/** Formats review duration hours into concise plain language. */
export function formatReviewDuration(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours) || hours < 0) return '—';
  if (hours < 1) {
    const mins = Math.max(1, Math.round(hours * 60));
    return `${mins}m`;
  }
  if (hours < 48) {
    const rounded = Math.round(hours * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded}h` : `${rounded.toFixed(1)}h`;
  }
  const days = Math.round((hours / 24) * 10) / 10;
  return Number.isInteger(days) ? `${days}d` : `${days.toFixed(1)}d`;
}

/**
 * Computes real case-review split (Open / Triaged / Dismissed), median time to review,
 * and open case aging buckets (`<24h`, `1-3d`, `3-7d`, `>7d`) from SOC timestamps.
 */
export function computeSocTriageMetrics(
  events: readonly SocAuditEvent[],
  nowMs: number = Date.now(),
): SocTriageMetrics {
  const cases = events.filter(
    (e) => !isSyntheticAuditEvent(e) && (isSecurityFinding(e) || Boolean(e.triage)),
  );
  let openCount = 0;
  let investigatingCount = 0;
  let resolvedCount = 0;
  let dismissedCount = 0;

  const reviewDurationsHours: number[] = [];
  let under24h = 0;
  let d1to3 = 0;
  let d3to7 = 0;
  let over7d = 0;

  for (const e of cases) {
    const status: SocTriageStatus = e.triage?.triageStatus ?? 'open';
    if (status === 'open') {
      openCount += 1;
      const eventMs = Date.parse(e.eventTs);
      if (Number.isFinite(eventMs)) {
        const ageHours = Math.max(0, (nowMs - eventMs) / 3_600_000);
        if (ageHours < 24) under24h += 1;
        else if (ageHours < 72) d1to3 += 1;
        else if (ageHours < 168) d3to7 += 1;
        else over7d += 1;
      }
    } else {
      if (status === 'investigating') investigatingCount += 1;
      else if (status === 'resolved') resolvedCount += 1;
      else if (status === 'false_positive') dismissedCount += 1;

      const eventMs = Date.parse(e.eventTs);
      const triagedMs = e.triage?.updatedAt ? Date.parse(e.triage.updatedAt) : NaN;
      if (Number.isFinite(eventMs) && Number.isFinite(triagedMs) && triagedMs >= eventMs) {
        reviewDurationsHours.push((triagedMs - eventMs) / 3_600_000);
      }
    }
  }

  const triagedCount = investigatingCount + resolvedCount;
  const reviewedCount = triagedCount + dismissedCount;

  let medianReviewHours: number | null = null;
  let within24hPct: number | null = null;
  if (reviewDurationsHours.length > 0) {
    reviewDurationsHours.sort((a, b) => a - b);
    const mid = Math.floor(reviewDurationsHours.length / 2);
    medianReviewHours =
      reviewDurationsHours.length % 2 === 0
        ? (reviewDurationsHours[mid - 1] + reviewDurationsHours[mid]) / 2
        : reviewDurationsHours[mid];
    const within24 = reviewDurationsHours.filter((h) => h <= 24).length;
    within24hPct = Math.round((within24 / reviewDurationsHours.length) * 100);
  }

  return {
    totalCases: cases.length,
    openCount,
    triagedCount,
    investigatingCount,
    resolvedCount,
    dismissedCount,
    reviewedCount,
    medianReviewHours,
    within24hPct,
    agingBuckets: [
      { id: '<24h', label: '< 24 hours', count: under24h, color: 'var(--viz-1)' },
      { id: '1-3d', label: '1 to 3 days', count: d1to3, color: 'var(--warn-fill)' },
      { id: '3-7d', label: '3 to 7 days', count: d3to7, color: 'var(--hot-fill)' },
      { id: '>7d', label: 'Over 7 days', count: over7d, color: 'var(--bad-fill)' },
    ],
  };
}

export function AuditSecurityView({ models }: { models: readonly ModelCatalogEntry[] }) {
  const { route, setParams } = useRoute();
  const { capabilities, role, can, tree, refreshInbox } = useSession();
  const { pushToast } = useToast();
  const filters = useAuditFilters('7d');
  const unitOptions = useUnitOptions();
  const { timeZone, range, day, q, app, unitId, fromDate, toDate, setFromDate, setToDate, clearDates } = filters;
  const verdict = parseVerdict(filters.kind);
  const triageStatus = parseTriage(filters.status);
  const normalizedApp = app ? normalizeClientSurface(app) : '';

  const isOff = capabilities.socViewerEnabled === false;
  const canViewSoc = can.canViewSocPromptAudit || (!role && capabilities.authMode === 'dev_open');
  const isOrgAdmin = !role || role === 'org_admin';
  const retentionDays = capabilities.deployedPromptAuditRetentionDays ?? 90;
  const modelNames = useMemo(() => buildModelNameMap(models), [models]);
  const buNameById = useMemo(
    () => new Map((tree?.organizations?.[0]?.businessUnits ?? []).map((u) => [u.buId, u.name])),
    [tree],
  );

  const [pageSize, setPageSize] = useState(25);
  const [showTestCalls, setShowTestCalls] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const filterKey = JSON.stringify([
    q,
    verdict,
    triageStatus,
    normalizedApp,
    range,
    day,
    unitId,
    fromDate,
    toDate,
    timeZone,
    showTestCalls,
  ]);
  const [page, setPage] = usePage(filterKey);
  const [forbidden, setForbidden] = useState(false);
  // Reviews saved here, so that the list and review pace card reflect them immediately.
  const [saved, setSaved] = useState<Record<string, SocCaseTriage>>({});
  // Partition and cluster hints captured when opening a row so the server skips full scans.
  const [selectedHints, setSelectedHints] = useState<{
    auditId: string;
    hints: SocAuditLookupHints;
  } | null>(null);

  const effectiveBounds = useMemo(
    () => customAuditWindow(range, day, timeZone, fromDate, toDate),
    [range, day, timeZone, fromDate, toDate],
  );
  const summaryBounds = useMemo(
    () => customAuditWindow(range, null, timeZone, fromDate, toDate),
    [range, timeZone, fromDate, toDate],
  );
  const seriesParams = useMemo(
    () => ({
      ...seriesWindowParams(range, fromDate, toDate),
      ...(unitId ? { scopeType: 'bu' as const, scopeId: unitId } : {}),
    }),
    [range, fromDate, toDate, unitId],
  );

  const query = {
    buId: unitId || undefined,
    verdict,
    triageStatus,
    search: q || undefined,
    includeTest: showTestCalls ? undefined : false,
    ...effectiveBounds,
  };
  const blocked = isOff || forbidden || !canViewSoc;

  const list = useLoad(
    blocked || !filters.ready ? null : JSON.stringify([filterKey, page, pageSize]),
    (signal) =>
      getSocLogsPage({ ...query, page, limit: pageSize }, { signal }).catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 403) setForbidden(true);
        throw err;
      }),
    'The findings could not be read.',
    true,
  );
  const chart = useLoad(
    blocked ? null : `findings:${JSON.stringify(seriesParams)}`,
    (signal) => getSeries(['findings_by_day'], seriesParams, signal),
    'The findings by day could not be read.',
    true,
  );
  // Bounded period sample for the BU × Category heatmap & Case Review Pace card.
  const insightsLoad = useLoad(
    blocked || !filters.ready
      ? null
      : `soc-insights:${JSON.stringify([unitId, summaryBounds.from, summaryBounds.to])}`,
    (signal) =>
      getSocLogsPage(
        {
          buId: unitId || undefined,
          from: summaryBounds.from,
          to: summaryBounds.to,
          includeTest: false,
          includeEval: false,
          page: 1,
          limit: ANALYTICS_SAMPLE_LIMIT,
        },
        { signal },
      ).catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 403) setForbidden(true);
        throw err;
      }),
    'The security insights could not be read.',
    true,
  );

  const rawEvents = list.data?.events ?? [];
  const events = useMemo(() => {
    if (!normalizedApp) return rawEvents;
    return rawEvents.filter((e) => {
      const surface = readEventClientSurface(e);
      return surface !== null && normalizeClientSurface(surface) === normalizedApp;
    });
  }, [rawEvents, normalizedApp]);
  const appFilterOmittedUnlabeled = useMemo(
    () => Boolean(normalizedApp) && rawEvents.some((e) => readEventClientSurface(e) === null),
    [normalizedApp, rawEvents],
  );
  const total = list.data?.total ?? 0;
  const found = chart.data?.findingsByDay;
  const chartError = chart.error ?? (chart.data && !found ? 'The findings by day could not be read.' : null);
  const [hidden, blockedCounts, foundTotal] = useMemo(() => {
    const days = found?.days ?? [];
    const add = (isBlocked: boolean) =>
      days.map((_, i) => (found?.types ?? []).reduce((n, t) => n + (t.blocked === isBlocked ? t.values[i] : 0), 0));
    return [add(false), add(true), (found?.hiddenCount ?? 0) + (found?.blockedCount ?? 0)];
  }, [found]);

  const insightEvents = useMemo(() => {
    const updated = (insightsLoad.data?.events ?? []).map((e) =>
      saved[e.auditId] ? { ...e, triage: saved[e.auditId] } : e,
    );
    if (!normalizedApp) return updated;
    return updated.filter((e) => {
      const surface = readEventClientSurface(e);
      return surface !== null && normalizeClientSurface(surface) === normalizedApp;
    });
  }, [insightsLoad.data, saved, normalizedApp]);
  const buMatrix = useMemo(() => buildBuFindingMatrix(insightEvents, buNameById), [insightEvents, buNameById]);
  const triageMetrics = useMemo(() => computeSocTriageMetrics(insightEvents), [insightEvents]);
  const insightsTruncated = (insightsLoad.data?.total ?? 0) > insightEvents.length;

  const activeAuditId = route.params.item ?? null;
  const activeLookupHints = useMemo<SocAuditLookupHints | undefined>(() => {
    if (!activeAuditId) return undefined;
    const match =
      events.find((e) => e.auditId === activeAuditId) ??
      insightEvents.find((e) => e.auditId === activeAuditId);
    if (match) {
      return {
        eventTs: match.eventTs,
        buId: match.buId,
        userEmail: match.userEmail,
      };
    }
    return selectedHints?.auditId === activeAuditId ? selectedHints.hints : undefined;
  }, [activeAuditId, events, insightEvents, selectedHints]);

  const [confirmRetentionOpen, setConfirmRetentionOpen] = useState(false);
  const [enforcingRetention, setEnforcingRetention] = useState(false);

  async function handleConfirmRetention() {
    if (!isOrgAdmin) return;
    setEnforcingRetention(true);
    try {
      const res = await enforceSocRetention();
      const purged = res.deletedRows ?? res.deletedCount ?? res.purgedCount ?? 0;
      setConfirmRetentionOpen(false);
      pushToast({
        variant: 'success',
        title: 'Expired records deleted',
        description:
          res.message ?? `Removed ${purged.toLocaleString('en-US')} records older than ${res.retentionDays ?? retentionDays} days.`,
      });
      list.reload();
      chart.reload();
      insightsLoad.reload();
      refreshInbox();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not delete expired records',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setEnforcingRetention(false);
    }
  }

  if (isOff) {
    return (
      <Card label="Security findings">
        <EmptyArt scene="list" title="Security findings are turned off" detail="Prompts are not kept in this environment. Requests are still listed under Costs." />
      </Card>
    );
  }
  if (forbidden || !canViewSoc) {
    return (
      <Card label="Security findings">
        <EmptyArt scene="list" title="Only for security auditors and admins" detail="Organization admins, business unit admins, and security auditors can inspect masked security findings." />
      </Card>
    );
  }

  async function handleExportJson() {
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    // Uses allowJson so downloadExportFile downloads the `application/json` payload directly while still gating non-2xx errors.
    const result = await downloadExportFile(exportSocAuditUrl(query), 'agy-soc-audit.json', {
      allowJson: true,
    });
    setExporting(false);
    if (!result.ok) {
      setExportError(result.error);
    }
  }

  const menu: MenuItem[] = [
    {
      id: 'export-json',
      label: 'Export JSON',
      hint: 'Masked findings matching your filters',
      onSelect: () => void handleExportJson(),
      disabled: exporting || events.length === 0,
    },
    ...(isOrgAdmin
      ? [
          {
            id: 'enforce-retention',
            label: 'Delete expired records now',
            hint: `Removes entries older than ${retentionDays} days`,
            onSelect: () => setConfirmRetentionOpen(true),
          },
        ]
      : []),
  ];

  const hasAnyFilter = filters.hasFilters || Boolean(fromDate || toDate) || !showTestCalls;
  const passed = total - foundTotal;
  const isWholePeriod = !hasAnyFilter && range !== '24h' && found !== undefined;
  const listFinding =
    !list.data || total === 0
      ? null
      : normalizedApp
        ? `**${countOf(events.length, 'prompt', 'prompts')}** match on this page.`
        : hasAnyFilter
          ? `**${countOf(total, 'prompt', 'prompts')}** match.`
          : isWholePeriod && range !== 'all' && passed > 0
            ? `**${countOf(foundTotal, 'prompt', 'prompts')}** with a finding, ${passed.toLocaleString('en-US')} without.`
            : `**${countOf(total, 'prompt', 'prompts')}**, newest first.`;
  const nothingFound = found !== undefined && foundTotal === 0 && buMatrix.totalFindings === 0;
  const selectableUnitIds = new Set(unitOptions.map((u) => u.value));

  const agingFinding =
    triageMetrics.totalCases === 0
      ? null
      : triageMetrics.openCount === 0
        ? `All **${countOf(triageMetrics.totalCases, 'finding', 'findings')}** reviewed.`
        : `**${countOf(triageMetrics.openCount, 'open case', 'open cases')}** awaiting review${
            triageMetrics.medianReviewHours !== null
              ? `; median time to review **${formatReviewDuration(triageMetrics.medianReviewHours)}**.`
              : '.'
          }`;

  return (
    <div className="space-y-[18px]" data-testid="audit-security-view">
      <AuditTopRow filters={filters}>
        <div className="ml-auto flex items-center gap-2">
          <RefreshButton
            loading={list.loading || insightsLoad.loading}
            onClick={() => {
              list.reload();
              chart.reload();
              insightsLoad.reload();
            }}
          />
          <MenuButton label={exporting ? 'Exporting…' : 'Export'} items={menu} testId="audit-security-export-menu" />
        </div>
      </AuditTopRow>

      {exportError ? (
        <ExportErrorBanner
          message={exportError}
          onDismiss={() => setExportError(null)}
          testId="audit-security-export-error"
        />
      ) : null}

      <Grid>
        {nothingFound ? null : (
          <>
            <DayChartCard
              title="Findings by day"
              days={found?.days ?? []}
              series={[
                { id: 'MASKED', label: 'Masked', values: hidden, color: HIDDEN_COLOR },
                { id: 'BLOCKED', label: 'Blocked', values: blockedCounts, color: BLOCKED_COLOR },
              ]}
              selected={verdict === 'MASKED' || verdict === 'BLOCKED' ? verdict : null}
              onSelect={(id) => filters.set({ kind: id ?? undefined })}
              filters={filters}
              finding={
                found
                  ? describeRecordDays(
                      found.days,
                      found.days.map((_, i) => hidden[i] + blockedCounts[i]),
                      'finding',
                      'findings',
                    )
                  : null
              }
              info="Prompts flagged by Model Armor. Select a category or day to filter the list below. Prompts that passed inspection are excluded."
              loading={chart.loading}
              error={chartError}
              onRetry={chart.reload}
            />
            <Card
              span={4}
              wide
              icon={Fingerprint}
              title="Findings by category"
              finding={found ? describeFindingKinds(found) : null}
              info="Each prompt counts once under its highest-severity finding. Red bars indicate blocked requests."
            >
              {chartError ? null : !found ? (
                <Skeleton className="h-[200px] w-full" />
              ) : (
                <BarList
                  label="Findings by category"
                  items={found.types.slice(0, 7).map((t) => {
                    const count = t.values.reduce((a, b) => a + b, 0);
                    return {
                      id: `${t.code}:${t.blocked}`,
                      label: `${kindOf(t.code).label}${t.blocked && found.types.some((o) => o.code === t.code && !o.blocked) ? ', blocked' : ''}`,
                      value: count,
                      display: count.toLocaleString('en-US'),
                      right: foundTotal > 0 ? `${Math.round((100 * count) / foundTotal)}%` : '0%',
                      icon: kindOf(t.code).icon,
                      color: t.blocked ? BLOCKED_COLOR : HIDDEN_COLOR,
                    };
                  })}
                />
              )}
            </Card>

            {/* Row 2: BU × Finding Category Risk Heatmap + Case Review Pace & Aging */}
            <Card
              span={7}
              wide
              icon={Grid2x2}
              tone="hot"
              title="Findings by business unit and category"
              testId="audit-security-bu-heatmap-card"
              finding={
                buMatrix.totalFindings > 0
                  ? `**${countOf(buMatrix.totalFindings, 'finding', 'findings')}** across ${countOf(buMatrix.rows.length, 'business unit', 'business units')} and ${countOf(buMatrix.cols.length, 'category', 'categories')}.`
                  : null
              }
              info={`Concentration of masked and blocked findings by business unit and category. ${
                insightsTruncated
                  ? `Based on the newest ${ANALYTICS_SAMPLE_LIMIT} records in this period.`
                  : 'Covers all findings in the selected period.'
              }${selectableUnitIds.size > 0 ? ' Select a cell to filter to that business unit.' : ''}`}
            >
              {insightsLoad.error ? (
                <LoadError what="Findings heatmap" detail={insightsLoad.error} onRetry={insightsLoad.reload} />
              ) : !insightsLoad.data ? (
                <Skeleton className="h-[220px] w-full" />
              ) : buMatrix.rows.length === 0 ? (
                <EmptyArt size="sm" scene="done" title="No findings by business unit in this period" />
              ) : (
                <MatrixHeatmap
                  label="Security findings by business unit and category"
                  tone="risk"
                  rows={buMatrix.rows}
                  cols={buMatrix.cols}
                  cells={buMatrix.cells}
                  valueLabel="Findings"
                  showValues
                  showRowSummary
                  showColSummary
                  onSelect={
                    selectableUnitIds.size > 0
                      ? (rowKey) => {
                          if (!selectableUnitIds.has(rowKey)) return;
                          filters.set(
                            unitId === rowKey
                              ? { scopeType: undefined, scopeId: undefined }
                              : { scopeType: 'bu', scopeId: rowKey },
                          );
                        }
                      : undefined
                  }
                />
              )}
            </Card>

            <Card
              span={5}
              wide
              icon={Clock}
              tone={triageMetrics.openCount > 0 ? 'warn' : 'good'}
              title="Case review pace and aging"
              testId="audit-security-triage-aging-card"
              finding={agingFinding}
              info={`Computed from finding timestamps and review updates. Test and evaluation calls are excluded. ${
                insightsTruncated
                  ? `Based on the newest ${ANALYTICS_SAMPLE_LIMIT} records in this period.`
                  : 'Covers all findings in the selected period.'
              }`}
              action={
                triageMetrics.within24hPct !== null ? (
                  <Chip tone={triageMetrics.within24hPct >= 80 ? 'good' : triageMetrics.within24hPct >= 50 ? 'warn' : 'bad'}>
                    {triageMetrics.within24hPct}% within 24h
                  </Chip>
                ) : null
              }
            >
              {insightsLoad.error ? (
                <LoadError what="Review pace" detail={insightsLoad.error} onRetry={insightsLoad.reload} />
              ) : !insightsLoad.data ? (
                <Skeleton className="h-[220px] w-full" />
              ) : triageMetrics.totalCases === 0 ? (
                <EmptyArt size="sm" scene="done" title="No cases to review" />
              ) : (
                <div className="flex flex-1 flex-col gap-4">
                  {/* Median time to review + status counts strip */}
                  <div className="grid grid-cols-2 gap-3">
                    <div
                      className="rounded-xl border border-line bg-paper/60 px-3.5 py-2.5"
                      data-testid="soc-median-time-to-review"
                    >
                      <p className="text-caption text-muted">Median time to review</p>
                      <p className="mt-1 font-mono-tabular text-title font-semibold text-secondary-ink">
                        {formatReviewDuration(triageMetrics.medianReviewHours)}
                      </p>
                      <p className="mt-0.5 text-caption text-muted">
                        {triageMetrics.reviewedCount > 0
                          ? `across ${countOf(triageMetrics.reviewedCount, 'reviewed case', 'reviewed cases')}`
                          : 'No reviewed cases yet'}
                      </p>
                    </div>
                    <div
                      className="rounded-xl border border-line bg-paper/60 px-3.5 py-2.5"
                      data-testid="soc-open-cases-summary"
                    >
                      <p className="text-caption text-muted">Open backlog</p>
                      <p className="mt-1 font-mono-tabular text-title font-semibold text-secondary-ink">
                        {triageMetrics.openCount.toLocaleString('en-US')}
                      </p>
                      <p className="mt-0.5 text-caption text-muted">
                        {triageMetrics.triagedCount.toLocaleString('en-US')} triaged ·{' '}
                        {triageMetrics.dismissedCount.toLocaleString('en-US')} dismissed
                      </p>
                    </div>
                  </div>

                  {/* Open vs Triaged vs Dismissed split */}
                  <div className="space-y-2" data-testid="soc-triage-split">
                    <SplitBar
                      label="Case review status"
                      parts={[
                        {
                          id: 'open',
                          label: 'Open',
                          value: triageMetrics.openCount,
                          color: 'var(--warn-fill)',
                          display: triageMetrics.openCount.toLocaleString('en-US'),
                        },
                        {
                          id: 'triaged',
                          label: 'Triaged',
                          value: triageMetrics.triagedCount,
                          color: 'var(--good-fill)',
                          display: triageMetrics.triagedCount.toLocaleString('en-US'),
                        },
                        {
                          id: 'dismissed',
                          label: 'Dismissed',
                          value: triageMetrics.dismissedCount,
                          color: 'var(--viz-0)',
                          display: triageMetrics.dismissedCount.toLocaleString('en-US'),
                        },
                      ]}
                    />
                    <Legend
                      items={[
                        { label: 'Open', color: 'var(--warn-fill)', display: triageMetrics.openCount.toLocaleString('en-US') },
                        { label: 'Triaged', color: 'var(--good-fill)', display: triageMetrics.triagedCount.toLocaleString('en-US') },
                        { label: 'Dismissed', color: 'var(--viz-0)', display: triageMetrics.dismissedCount.toLocaleString('en-US') },
                      ]}
                    />
                  </div>

                  {/* Open Case Aging buckets (<24h, 1-3d, 3-7d, >7d) */}
                  <div className="border-t border-line pt-3" data-testid="soc-open-case-aging">
                    <p className="mb-2 text-caption font-semibold text-mid">Open case aging</p>
                    {triageMetrics.openCount === 0 ? (
                      <p className="text-small text-muted">No open cases waiting for review.</p>
                    ) : (
                      <BarList
                        label="Open cases by age"
                        items={triageMetrics.agingBuckets.map((b) => ({
                          id: b.id,
                          label: b.label,
                          value: b.count,
                          display: b.count.toLocaleString('en-US'),
                          color: b.color,
                        }))}
                      />
                    )}
                  </div>
                </div>
              )}
            </Card>
          </>
        )}

        <Card flush icon={ScrollText} tone="plain" title="Prompts" finding={listFinding} info="Sensitive values are removed before a prompt is stored. Opening one is recorded in Admin changes. Test and evaluation calls are labeled and excluded from open case counts.">
          {list.data && total === 0 && !hasAnyFilter ? null : (
            <FilterRow filters={filters}>
              <SearchBox
                value={q}
                onChange={(next) => filters.set({ q: next || undefined })}
                label="Search security findings by user or model"
                placeholder="Email or model…"
                testId="audit-search-input"
                className="sm:max-w-[172px]"
              />
              <FilterSelect
                label="Filter by outcome"
                value={verdict ?? ''}
                options={[
                  { value: '', label: 'All outcomes' },
                  { value: 'BLOCKED', label: 'Blocked' },
                  { value: 'MASKED', label: 'Masked' },
                  { value: 'PASS', label: 'Passed' },
                ]}
                onChange={(kind) => filters.set({ kind })}
              />
              <FilterSelect
                label="Filter by review status"
                value={triageStatus ?? ''}
                options={[{ value: '', label: 'All reviews' }, ...TRIAGE_OPTIONS]}
                onChange={(status) => filters.set({ status })}
              />
              <FilterSelect
                label="Filter by app"
                testId="audit-security-app-filter"
                value={app}
                options={AUDIT_APP_OPTIONS}
                onChange={(next) => filters.set({ app: next })}
              />
              <UnitFilter filters={filters} />
              <DateRangeInputs
                fromDate={fromDate}
                toDate={toDate}
                onFromChange={setFromDate}
                onToChange={setToDate}
                onClear={clearDates}
                testIdPrefix="audit-security"
                itemName="security findings"
              />
              <label
                data-testid="audit-security-show-tests-toggle"
                className={cn(
                  'inline-flex h-10 cursor-pointer items-center gap-2 rounded-[9px] border px-3 text-small transition-colors select-none sm:h-9',
                  !showTestCalls
                    ? 'border-plot/60 bg-accent-subtle/30 font-medium text-secondary-ink'
                    : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
                )}
              >
                <input
                  type="checkbox"
                  checked={showTestCalls}
                  onChange={(e) => setShowTestCalls(e.target.checked)}
                  className="size-3.5 rounded border-line-strong accent-[var(--plot)]"
                />
                <span className="whitespace-nowrap">Show test calls</span>
              </label>
            </FilterRow>
          )}

          {appFilterOmittedUnlabeled ? (
            <p
              data-testid="audit-security-app-filter-note"
              className="px-[18px] pb-3 text-caption text-muted"
            >
              Showing findings on this page that match the selected app. Records without a reported app are hidden.
            </p>
          ) : null}

          {list.error ? (
            <div className="px-[18px] pb-[18px]">
              <LoadError what="Security findings" detail={list.error} onRetry={list.reload} />
            </div>
          ) : !list.data ? (
            <TimelineSkeleton />
          ) : events.length === 0 ? (
            <EmptyArt
              scene={hasAnyFilter ? 'search' : 'done'}
              title={hasAnyFilter ? 'No findings match these filters' : 'No findings in this period'}
              detail="Prompts that were masked or blocked appear here with sensitive values removed."
              action={
                hasAnyFilter || range !== 'all' ? (
                  <button
                    type="button"
                    onClick={() => {
                      setFromDate('');
                      setToDate('');
                      setShowTestCalls(true);
                      filters.clear({ range: 'all' });
                    }}
                    className="ledger-btn-secondary"
                  >
                    Show all time
                  </button>
                ) : undefined
              }
            />
          ) : (
            <Timeline label="Prompts" items={events} dayFor={(e) => dayOf(e.eventTs, timeZone)} timeZone={timeZone} busy={list.loading}>
              {(item) => (
                <FindingRow
                  key={item.auditId}
                  item={saved[item.auditId] ? { ...item, triage: saved[item.auditId] } : item}
                  model={resolveFriendlyModelName(item.servedModel, modelNames)}
                  timeZone={timeZone}
                  onOpen={() => {
                    setSelectedHints({
                      auditId: item.auditId,
                      hints: {
                        eventTs: item.eventTs,
                        buId: item.buId,
                        userEmail: item.userEmail,
                      },
                    });
                    setParams({ item: item.auditId }, { replace: false });
                  }}
                />
              )}
            </Timeline>
          )}

          {list.data && (total > pageSize || page > 1) ? (
            <PaginationBar
              page={page}
              pageSize={pageSize}
              total={total}
              totalPages={Math.max(1, Math.ceil(total / pageSize))}
              itemLabel="prompts"
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
            />
          ) : null}
          <p className="px-[18px] py-3 text-caption text-muted">
            Kept for <span data-testid="soc-retention-days">{retentionDays} days</span>.
          </p>
        </Card>
      </Grid>

      <SecurityFindingDrawer
        auditId={activeAuditId}
        hints={activeLookupHints}
        models={models}
        timeZone={timeZone}
        onClose={() => {
          setSelectedHints(null);
          setParams({ item: undefined }, { replace: true });
        }}
        onSaved={(auditId, triage) => setSaved((prev) => ({ ...prev, [auditId]: triage }))}
      />

      {confirmRetentionOpen ? (
        <Dialog
          title="Delete expired security findings?"
          busy={enforcingRetention}
          onClose={() => setConfirmRetentionOpen(false)}
          testId="confirm-soc-retention-dialog"
          footer={
            <>
              <button type="button" disabled={enforcingRetention} onClick={() => setConfirmRetentionOpen(false)} className="ledger-btn-secondary">
                Cancel
              </button>
              <button
                type="button"
                data-testid="btn-enforce-soc-retention"
                disabled={enforcingRetention}
                onClick={() => void handleConfirmRetention()}
                className="ledger-btn-danger"
              >
                {enforcingRetention ? 'Deleting…' : 'Delete expired records'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            This permanently deletes security findings older than{' '}
            <strong className="font-mono-tabular font-semibold text-ink">{retentionDays} days</strong>. Newer records stay.
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}

export function FindingRow({ item, model, timeZone, onOpen }: { item: SocAuditEvent; model: string; timeZone: string; onOpen: () => void }) {
  const what = describeFindingEvent(item);
  const Icon = what.icon;
  const name = item.userName ?? nameFromEmail(item.userEmail);
  const triage = triageLabel(item.triage?.triageStatus ?? 'open');
  const isBlocked = item.modelArmorVerdict === 'BLOCKED';
  const originBadges = auditOriginBadges(item);
  const clientSurface = readEventClientSurface(item);
  const isSynthetic = isSyntheticAuditEvent(item);
  const showTriageTag =
    (what.kind || item.triage) &&
    (!isSynthetic || (item.triage != null && item.triage.triageStatus !== 'open'));
  return (
    <TimelineRow
      testId={`soc-card-${item.auditId}`}
      lead={
        <span
          aria-hidden="true"
          className={cn(
            'grid size-[34px] place-items-center rounded-[10px]',
            isBlocked
              ? 'bg-bad-soft text-bad'
              : what.kind
                ? 'bg-[color-mix(in_srgb,var(--viz-3)_14%,var(--card))] text-[color:var(--viz-3)]'
                : 'bg-good-soft text-good',
          )}
        >
          <Icon className="size-[17px]" strokeWidth={1.75} />
        </span>
      }
      title={
        <span title={item.userEmail}>
          {name} · {what.kind ? what.kind.label : 'Prompt inspected'}
          {what.extraCount > 0 ? <span className="font-normal text-muted"> (+{what.extraCount} more)</span> : null}
        </span>
      }
      sub={
        <>
          {isBlocked
            ? `Blocked before reaching ${model}`
            : what.kind
              ? `Masked before reaching ${model}`
              : `Passed inspection for ${model}`}
          {item.triage?.resolutionNote ? ` · ${item.triage.resolutionNote}` : ''}
        </>
      }
      aside={
        <>
          {originBadges.map((badge) => (
            <span
              key={badge.kind}
              data-testid={`soc-origin-${badge.kind}-${item.auditId}`}
              className="inline-flex max-w-[240px]"
            >
              <Chip tone="plain" title={badge.label}>
                {badge.label}
              </Chip>
            </span>
          ))}
          {clientSurface ? (
            <Chip tone="plain" title={formatAuditClientSurface(clientSurface)}>
              {formatAuditClientSurface(clientSurface)}
            </Chip>
          ) : null}
          <Chip tone={isBlocked ? 'bad' : 'plain'}>{isBlocked ? 'Blocked' : what.kind ? what.kind.label : 'Passed'}</Chip>
          {showTriageTag ? <StatusTag label={triage.label} tone={triage.tone} /> : null}
        </>
      }
      at={item.eventTs}
      timeZone={timeZone}
      action={
        <button type="button" data-testid={`open-finding-${item.auditId}`} onClick={onOpen} className="ledger-btn-secondary ledger-btn-sm max-sm:min-h-10">
          Inspect
        </button>
      }
    />
  );
}
