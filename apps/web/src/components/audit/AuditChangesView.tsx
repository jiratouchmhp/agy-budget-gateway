import { useMemo, useState } from 'react';
import {
  ADMIN_CHANGE_KINDS,
  ADMIN_CHANGE_KIND_LABELS,
  adminChangeKindOf,
  countOf,
  describeChangePeople,
  describeRecordDays,
  type AdminAuditEvent,
  type AdminChangeKind,
} from '@agy/shared';
import {
  ChevronDown,
  Code2,
  Cpu,
  KeyRound,
  Moon,
  Settings,
  ShieldAlert,
  UserPen,
  Users,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import { exportAdminAuditUrl, getAdminAuditLogs } from '../../api/client';
import { getSeries } from '../../api/series';
import { cn } from '../../utils/cn';
import { formatRoleLabel } from '../../utils/format';
import { sanitizePlainText } from '../finops/finopsFormat';
import { downloadExportFile } from '../costs/costsUtils';
import { ExportErrorBanner } from '../costs/parts';
import { PaginationBar } from '../PaginationBar';
import { Legend, SplitBar } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { Face } from '../ui/Face';
import { MenuButton } from '../ui/Menu';
import { LoadError, Skeleton } from '../ui/Page';
import { SearchBox } from '../ui/SearchBox';
import { useLoad } from '../ui/useLoad';
import { AuditTopRow, DateRangeInputs, FilterRow, FilterSelect, RefreshButton, UnitFilter } from './AuditControls';
import { DayChartCard } from './DayChartCard';
import { BadgedFace, Timeline, TimelineRow, TimelineSkeleton } from './Timeline';
import {
  clockTime,
  customAuditWindow,
  dayOf,
  formatAdminActionLabel,
  formatAdminTargetType,
  nameFromEmail,
  seriesWindowParams,
} from './auditUtils';
import { useAuditFilters, usePage } from './useAuditFilters';

const KINDS: Record<AdminChangeKind, { icon: LucideIcon; color: string }> = {
  budgets: { icon: Wallet, color: 'var(--viz-1)' },
  people: { icon: Users, color: 'var(--viz-2)' },
  access: { icon: KeyRound, color: 'var(--viz-3)' },
  models: { icon: Cpu, color: 'var(--viz-4)' },
  other: { icon: Settings, color: 'var(--viz-0)' },
};

export type DiffChangeType = 'added' | 'removed' | 'changed' | 'unchanged';

export interface StructuredDiffRow {
  field: string;
  before: string;
  after: string;
  changeType: DiffChangeType;
}

export interface StructuredDiffResult {
  rows: StructuredDiffRow[];
  changedCount: number;
  addedCount: number;
  removedCount: number;
  unchangedCount: number;
  parseFailed: boolean;
}

export interface AuditChangeRiskFlags {
  isOffHours: boolean;
  isPrivilegeEscalation: boolean;
  privilegeLabel: string | null;
  offHoursLabel: string | null;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function flattenObject(value: unknown, prefix = '', depth = 0, out: Map<string, unknown> = new Map()): Map<string, unknown> {
  if (value === undefined) return out;
  if (isPlainRecord(value) && depth < 4) {
    const keys = Object.keys(value);
    if (keys.length === 0 && prefix) {
      out.set(prefix, {});
      return out;
    }
    for (const k of keys) {
      const path = prefix ? `${prefix}.${k}` : k;
      const child = value[k];
      if (isPlainRecord(child) && depth + 1 < 4 && Object.keys(child).length > 0) {
        flattenObject(child, path, depth + 1, out);
      } else {
        out.set(path, child);
      }
    }
    return out;
  }
  out.set(prefix || 'value', value);
  return out;
}

function formatDiffValue(val: unknown): string {
  if (val === undefined) return '—';
  if (val === null) return 'null';
  if (typeof val === 'string') return val;
  if (typeof val === 'number') return Number.isFinite(val) ? val.toLocaleString('en-US') : String(val);
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function tryParseJson(raw: string | null | undefined): { ok: true; value: unknown } | { ok: false } {
  if (!raw || !raw.trim()) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

/** Parses `beforeJson` and `afterJson` into a scannable field-level diff table. */
export function buildStructuredJsonDiff(
  beforeJson: string | null | undefined,
  afterJson: string | null | undefined,
): StructuredDiffResult {
  const beforeParsed = tryParseJson(beforeJson);
  const afterParsed = tryParseJson(afterJson);
  if (!beforeParsed.ok || !afterParsed.ok) {
    return {
      rows: [],
      changedCount: 0,
      addedCount: 0,
      removedCount: 0,
      unchangedCount: 0,
      parseFailed: true,
    };
  }

  const beforeMap = beforeParsed.value !== undefined ? flattenObject(beforeParsed.value) : new Map<string, unknown>();
  const afterMap = afterParsed.value !== undefined ? flattenObject(afterParsed.value) : new Map<string, unknown>();
  const keys = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort((a, b) => a.localeCompare(b));

  const rows: StructuredDiffRow[] = [];
  let changedCount = 0;
  let addedCount = 0;
  let removedCount = 0;
  let unchangedCount = 0;

  for (const field of keys) {
    const hasBefore = beforeMap.has(field);
    const hasAfter = afterMap.has(field);
    const bVal = hasBefore ? beforeMap.get(field) : undefined;
    const aVal = hasAfter ? afterMap.get(field) : undefined;
    const bKey = hasBefore ? JSON.stringify(bVal) : '';
    const aKey = hasAfter ? JSON.stringify(aVal) : '';

    let changeType: DiffChangeType;
    if (!hasBefore && hasAfter) {
      changeType = 'added';
      addedCount += 1;
    } else if (hasBefore && !hasAfter) {
      changeType = 'removed';
      removedCount += 1;
    } else if (bKey !== aKey) {
      changeType = 'changed';
      changedCount += 1;
    } else {
      changeType = 'unchanged';
      unchangedCount += 1;
    }

    rows.push({
      field,
      before: formatDiffValue(bVal),
      after: formatDiffValue(aVal),
      changeType,
    });
  }

  const priority: Record<DiffChangeType, number> = { changed: 0, added: 1, removed: 2, unchanged: 3 };
  rows.sort((a, b) => priority[a.changeType] - priority[b.changeType] || a.field.localeCompare(b.field));

  return { rows, changedCount, addedCount, removedCount, unchangedCount, parseFailed: false };
}

const PRIVILEGE_ACTION_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /break[_-]?glass|emergency[_-]?access/i, label: 'Break-glass' },
  { re: /idp[._-]?cutover|auth[._-]?cutover|auth[._-]?posture/i, label: 'Sign-in cutover' },
  { re: /role[_.-]?chang|role[_.-]?updat|role[_.-]?promot|role[_.-]?grant|privilege/i, label: 'Role changed' },
];

/**
 * Flags off-hours activity (weekend or outside 07:00–20:00 in org timezone) and
 * privilege-escalation actions (`role_changed`, `idp.cutover`, `break_glass`, or role mutations).
 */
export function classifyAuditChangeRisk(
  event: Pick<AdminAuditEvent, 'action' | 'eventTs' | 'beforeJson' | 'afterJson' | 'authSource'>,
  timeZone: string,
): AuditChangeRiskFlags {
  let privilegeLabel: string | null = null;
  for (const rule of PRIVILEGE_ACTION_PATTERNS) {
    if (rule.re.test(event.action)) {
      privilegeLabel = rule.label;
      break;
    }
  }
  if (!privilegeLabel && event.authSource && /break[_-]?glass/i.test(event.authSource)) {
    privilegeLabel = 'Break-glass';
  }
  if (!privilegeLabel && (event.beforeJson || event.afterJson)) {
    const beforeP = tryParseJson(event.beforeJson);
    const afterP = tryParseJson(event.afterJson);
    if (
      beforeP.ok &&
      afterP.ok &&
      isPlainRecord(beforeP.value) &&
      isPlainRecord(afterP.value) &&
      beforeP.value.role !== undefined &&
      afterP.value.role !== undefined &&
      beforeP.value.role !== afterP.value.role
    ) {
      privilegeLabel = 'Role changed';
    }
  }

  let isOffHours = false;
  const ts = Date.parse(event.eventTs);
  if (Number.isFinite(ts)) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        weekday: 'short',
        hour: 'numeric',
        hourCycle: 'h23',
      }).formatToParts(new Date(ts));
      const weekday = parts.find((p) => p.type === 'weekday')?.value ?? '';
      const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '12');
      const isWeekend = weekday === 'Sat' || weekday === 'Sun';
      isOffHours = isWeekend || hour < 7 || hour >= 20;
    } catch {
      isOffHours = false;
    }
  }

  return {
    isOffHours,
    isPrivilegeEscalation: privilegeLabel !== null,
    privilegeLabel,
    offHoursLabel: isOffHours ? 'Off-hours' : null,
  };
}

export function AuditChangesView() {
  const filters = useAuditFilters('30d');
  const { q, range, day, unitId, timeZone, fromDate, toDate, setFromDate, setToDate, clearDates } = filters;
  const kind = ADMIN_CHANGE_KINDS.find((k) => k === filters.kind) ?? null;

  const [pageSize, setPageSize] = useState(25);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const filterKey = JSON.stringify([q, kind, range, day, unitId, fromDate, toDate, timeZone]);
  const [page, setPage] = usePage(filterKey);
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());

  const effectiveBounds = useMemo(
    () => customAuditWindow(range, day, timeZone, fromDate, toDate),
    [range, day, timeZone, fromDate, toDate],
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
    kind: kind ?? undefined,
    search: q || undefined,
    ...effectiveBounds,
  };
  const list = useLoad(
    filters.ready ? JSON.stringify([filterKey, page, pageSize]) : null,
    (signal) => getAdminAuditLogs({ ...query, page, limit: pageSize }, { signal }),
    'The admin changes could not be read.',
    true,
  );
  const chart = useLoad(
    `changes:${JSON.stringify(seriesParams)}`,
    (signal) => getSeries(['activity_by_day'], seriesParams, signal),
    'The changes by day could not be read.',
    true,
  );

  const events = list.data?.events ?? [];
  const total = list.data?.total ?? 0;
  const activity = chart.data?.activityByDay;
  const perDay = activity?.changes ?? null;
  const chartError = chart.error ?? (chart.data && !perDay ? 'The changes by day could not be read.' : null);
  const inChart = (perDay ?? []).reduce((a, b) => a + b, 0);
  const people = activity?.changePeople ?? null;
  const topPeople = (people?.top ?? []).map((p) => ({ ...p, name: p.displayName ?? nameFromEmail(p.email) }));
  const restCount = inChart - topPeople.reduce((n, p) => n + p.count, 0);
  const hasAnyFilter = filters.hasFilters || Boolean(fromDate || toDate);

  const kindParts = (activity?.changeKinds ?? []).map((k) => {
    const value = k.values.reduce((a, b) => a + b, 0);
    return { id: k.kind, label: ADMIN_CHANGE_KIND_LABELS[k.kind], value, color: KINDS[k.kind].color, display: value.toLocaleString('en-US') };
  });

  function toggle(auditId: string) {
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (!next.delete(auditId)) next.add(auditId);
      return next;
    });
  }

  async function handleExport(format: 'csv' | 'ndjson') {
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    const filename = format === 'csv' ? 'agy-admin-audit.csv' : 'agy-admin-audit.ndjson';
    const result = await downloadExportFile(exportAdminAuditUrl(format, query), filename);
    setExporting(false);
    if (!result.ok) {
      setExportError(result.error);
    }
  }

  return (
    <div className="space-y-[18px]" data-testid="admin-audit-table">
      <AuditTopRow filters={filters}>
        <div className="ml-auto flex items-center gap-2">
          <RefreshButton
            loading={list.loading}
            onClick={() => {
              list.reload();
              chart.reload();
            }}
          />
          <MenuButton
            label={exporting ? 'Exporting…' : 'Export'}
            testId="audit-changes-export-menu"
            items={[
              {
                id: 'csv',
                label: 'Export CSV',
                hint: 'For spreadsheets, matching your filters',
                onSelect: () => void handleExport('csv'),
                disabled: exporting || events.length === 0,
              },
              {
                id: 'ndjson',
                label: 'Export NDJSON',
                hint: 'Newline-delimited JSON for SIEM and log pipelines',
                onSelect: () => void handleExport('ndjson'),
                disabled: exporting || events.length === 0,
              },
            ]}
          />
        </div>
      </AuditTopRow>

      {exportError ? (
        <ExportErrorBanner
          message={exportError}
          onDismiss={() => setExportError(null)}
          testId="audit-changes-export-error"
        />
      ) : null}

      <Grid>
        {perDay && inChart === 0 ? null : (
          <>
            <DayChartCard
              title="Changes by day"
              days={activity?.days ?? []}
              series={(activity?.changeKinds ?? []).map((k) => ({ id: k.kind, label: ADMIN_CHANGE_KIND_LABELS[k.kind], values: k.values, color: KINDS[k.kind].color }))}
              selected={kind}
              onSelect={(id) => filters.set({ kind: id ?? undefined })}
              filters={filters}
              finding={activity && perDay ? describeRecordDays(activity.days, perDay, 'change', 'changes') : null}
              info="Permanent audit trail of changes to budgets, users, access, models, and settings. Select a category or day to filter the log."
              loading={chart.loading}
              error={chartError}
              onRetry={chart.reload}
            />
            <Card
              span={4}
              wide
              icon={UserPen}
              title="Top actors"
              finding={people ? describeChangePeople({ total: people.total, top: topPeople }, inChart) : null}
              info="Select a user to filter by their changes. Scheduled jobs appear under their system identity."
            >
              {chartError ? null : !people || !activity ? (
                <Skeleton className="h-[200px] w-full" />
              ) : (
                <>
                  <ul data-viz="bar-list" aria-label="Changes by actor" className="-my-1">
                    {topPeople.map((p, i) => {
                      const active = q.toLowerCase() === p.email;
                      return (
                        <li key={p.email}>
                          <button
                            type="button"
                            aria-pressed={active}
                            title={p.email}
                            onClick={() => filters.set({ q: active ? undefined : p.email })}
                            className={cn('-mx-2 flex w-[calc(100%+1rem)] items-center gap-2.5 rounded-lg px-2 py-[7px] text-left transition-colors hover:bg-row-hover', active && 'bg-accent-subtle')}
                          >
                            <Face name={p.name} size={30} />
                            <span className="min-w-0 flex-1">
                              <span className="flex items-baseline gap-2 text-small text-ink">
                                <span className="truncate">{p.name}</span>
                                <span className="ml-auto font-mono-tabular font-semibold">{p.count.toLocaleString('en-US')}</span>
                              </span>
                              <span className="mt-1 block h-[7px] overflow-hidden rounded-full bg-well">
                                <span
                                  className="anim-grow-x block h-full rounded-full bg-[var(--viz-1)]"
                                  style={{ width: `${(100 * p.count) / topPeople[0].count}%`, animationDelay: `${i * 40}ms` }}
                                />
                              </span>
                            </span>
                          </button>
                        </li>
                      );
                    })}
                    {people.total > topPeople.length ? (
                      <li className="pt-2 text-caption text-muted">
                        {countOf(people.total - topPeople.length, 'other actor', 'other actors')}, {countOf(restCount, 'change', 'changes')}
                      </li>
                    ) : null}
                  </ul>
                  <div className="mt-auto space-y-2.5 pt-5">
                    <SplitBar label="Changes by kind" parts={kindParts} />
                    <Legend items={kindParts} />
                  </div>
                </>
              )}
            </Card>
          </>
        )}

        <Card
          flush
          icon={Settings}
          tone="plain"
          title="Changes"
          finding={list.data && total > 0 ? `**${countOf(total, 'change', 'changes')}**${hasAnyFilter ? ' match' : ', newest first'}.` : null}
        >
          {list.data && total === 0 && !hasAnyFilter ? null : (
            <FilterRow filters={filters}>
              <SearchBox
                value={q}
                onChange={(next) => filters.set({ q: next || undefined })}
                label="Search admin changes by user, action, or summary"
                placeholder="Email or change…"
                testId="audit-changes-search"
                className="sm:max-w-[188px]"
              />
              <FilterSelect
                label="Filter by kind of change"
                value={kind ?? ''}
                options={[{ value: '', label: 'All changes' }, ...ADMIN_CHANGE_KINDS.map((k) => ({ value: k, label: ADMIN_CHANGE_KIND_LABELS[k] }))]}
                onChange={(next) => filters.set({ kind: next })}
              />
              <UnitFilter filters={filters} />
              <DateRangeInputs
                fromDate={fromDate}
                toDate={toDate}
                onFromChange={setFromDate}
                onToChange={setToDate}
                onClear={clearDates}
                testIdPrefix="audit-changes"
                itemName="admin changes"
              />
            </FilterRow>
          )}

          {list.error ? (
            <div className="px-[18px] pb-[18px]">
              <LoadError what="Admin changes" detail={list.error} onRetry={list.reload} />
            </div>
          ) : !list.data ? (
            <TimelineSkeleton />
          ) : events.length === 0 ? (
            <EmptyArt
              scene={hasAnyFilter ? 'search' : 'list'}
              title={hasAnyFilter ? 'No changes match these filters' : range === 'all' ? 'No changes yet' : 'No changes in this period'}
              detail="Changes to budgets, roles, models, SSO, and access appear here."
              action={
                hasAnyFilter || range !== 'all' ? (
                  <button
                    type="button"
                    onClick={() => {
                      setFromDate('');
                      setToDate('');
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
            <Timeline label="Admin changes" items={events} dayFor={(e) => dayOf(e.eventTs, timeZone)} timeZone={timeZone} busy={list.loading}>
              {(event) => (
                <ChangeRow
                  key={event.auditId}
                  event={event}
                  hasButtons={events.some(hasDetails)}
                  timeZone={timeZone}
                  isOpen={openIds.has(event.auditId)}
                  onToggle={() => toggle(event.auditId)}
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
              itemLabel="changes"
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
            />
          ) : null}
        </Card>
      </Grid>
    </div>
  );
}

const hasDetails = (e: AdminAuditEvent) => Boolean(e.beforeJson || e.afterJson || e.clientIp || e.requestId);

/** `hasButtons` keeps the column for the button, so that the times stay in line. */
function ChangeRow({
  event,
  hasButtons,
  timeZone,
  isOpen,
  onToggle,
}: {
  event: AdminAuditEvent;
  hasButtons: boolean;
  timeZone: string;
  isOpen: boolean;
  onToggle: () => void;
}) {
  const name = event.actorName ?? nameFromEmail(event.actorEmail);
  const risk = classifyAuditChangeRisk(event, timeZone);
  return (
    <TimelineRow
      testId={`admin-audit-row-${event.auditId}`}
      lead={
        <BadgedFace
          name={name}
          icon={KINDS[adminChangeKindOf(event.action)].icon}
          tone={risk.isPrivilegeEscalation ? 'bad' : risk.isOffHours ? 'warn' : 'plain'}
        />
      }
      title={sanitizePlainText(event.summary) || `${formatAdminTargetType(event.targetType)} ${event.targetId}`}
      sub={
        <span title={event.actorEmail}>
          {name}
          {event.actorRole ? ` · ${formatRoleLabel(event.actorRole)}` : ''}
        </span>
      }
      aside={
        <>
          {risk.isPrivilegeEscalation && risk.privilegeLabel ? (
            <Chip
              tone="bad"
              icon={ShieldAlert}
              title={`High-privilege security action: ${event.action}`}
              className="shrink-0"
            >
              {risk.privilegeLabel}
            </Chip>
          ) : null}
          {risk.isOffHours && risk.offHoursLabel ? (
            <Chip
              tone="warn"
              icon={Moon}
              title={`Recorded outside standard business hours (${clockTime(event.eventTs, timeZone)} ${timeZone})`}
              className="shrink-0"
            >
              {risk.offHoursLabel}
            </Chip>
          ) : null}
          <Chip title={`${formatAdminTargetType(event.targetType)}: ${event.action}`} className="shrink-0">
            {formatAdminActionLabel(event.action)}
          </Chip>
        </>
      }
      at={event.eventTs}
      timeZone={timeZone}
      action={
        hasDetails(event) ? (
          <button
            type="button"
            aria-expanded={isOpen}
            aria-label={isOpen ? 'Hide change details' : 'Show change details'}
            onClick={onToggle}
            className="ledger-btn-secondary ledger-btn-sm max-sm:min-h-10"
          >
            <ChevronDown className={cn('size-3.5 transition-transform duration-200', isOpen && 'rotate-180')} aria-hidden="true" />
            {isOpen ? 'Hide' : 'Details'}
          </button>
        ) : hasButtons ? null : undefined
      }
      below={isOpen ? <ChangeDetails event={event} timeZone={timeZone} /> : null}
    />
  );
}

function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** Expandable field-level structured diff with optional raw JSON fallback toggle. */
export function ChangeDetails({ event, timeZone = 'UTC' }: { event: AdminAuditEvent; timeZone?: string }) {
  const [showRawJson, setShowRawJson] = useState(false);
  const [showUnchanged, setShowUnchanged] = useState(false);
  const diff = useMemo(
    () => buildStructuredJsonDiff(event.beforeJson, event.afterJson),
    [event.beforeJson, event.afterJson],
  );
  const risk = useMemo(() => classifyAuditChangeRisk(event, timeZone), [event, timeZone]);

  const facts = [
    ['Target ID', event.targetId],
    ['Email', event.actorEmail],
    ['Client IP', event.clientIp],
    ['Request ID', event.requestId],
    ['Sign-in method', event.authSource],
  ].filter((f): f is [string, string] => Boolean(f[1]));
  const states = [
    ['Before', event.beforeJson],
    ['After', event.afterJson],
  ].filter((s): s is [string, string] => Boolean(s[1]));

  const hasDiffRows = !diff.parseFailed && diff.rows.length > 0;
  const totalDeltaRows = diff.addedCount + diff.changedCount + diff.removedCount;
  const visibleRows =
    showUnchanged || totalDeltaRows === 0
      ? diff.rows
      : diff.rows.filter((r) => r.changeType !== 'unchanged');

  return (
    <div data-testid={`admin-audit-detail-${event.auditId}`} className="anim-fade space-y-3 bg-paper/70 px-[18px] py-4 text-small">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <dl className="flex flex-wrap gap-x-5 gap-y-1 text-caption text-muted">
          {facts.map(([label, value]) => (
            <div key={label} className="flex min-w-0 gap-1">
              <dt>{label}:</dt>
              <dd className="min-w-0 font-mono-tabular font-semibold break-all text-ink">{value}</dd>
            </div>
          ))}
        </dl>
        {states.length > 0 && hasDiffRows ? (
          <button
            type="button"
            data-testid={`toggle-raw-json-${event.auditId}`}
            onClick={() => setShowRawJson((v) => !v)}
            className="ledger-btn-secondary ledger-btn-sm shrink-0"
          >
            <Code2 className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            {showRawJson ? 'Structured diff' : 'View raw JSON'}
          </button>
        ) : null}
      </div>

      {risk.isPrivilegeEscalation || risk.isOffHours ? (
        <div className="flex flex-wrap items-center gap-2 text-caption text-mid">
          {risk.isPrivilegeEscalation && risk.privilegeLabel ? (
            <Chip tone="bad" icon={ShieldAlert}>
              {risk.privilegeLabel}
            </Chip>
          ) : null}
          {risk.isOffHours ? (
            <Chip tone="warn" icon={Moon}>
              Off-hours ({clockTime(event.eventTs, timeZone)} {timeZone})
            </Chip>
          ) : null}
        </div>
      ) : null}

      {states.length > 0 ? (
        showRawJson || !hasDiffRows ? (
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2" data-testid={`admin-audit-raw-json-${event.auditId}`}>
            {states.map(([label, json]) => (
              <div key={label} className="min-w-0">
                <p className="mb-1 text-caption font-semibold text-muted">{label}</p>
                <pre className="max-h-48 overflow-auto rounded-lg border border-line bg-card p-3 font-code text-caption whitespace-pre-wrap text-ink">
                  {prettyJson(json)}
                </pre>
              </div>
            ))}
          </div>
        ) : (
          <div className="space-y-2" data-testid={`admin-audit-diff-table-${event.auditId}`}>
            <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-muted">
              <div className="flex flex-wrap items-center gap-2">
                {diff.changedCount > 0 ? <Chip tone="warn">{diff.changedCount} changed</Chip> : null}
                {diff.addedCount > 0 ? <Chip tone="good">+{diff.addedCount} added</Chip> : null}
                {diff.removedCount > 0 ? <Chip tone="bad">-{diff.removedCount} removed</Chip> : null}
                {totalDeltaRows === 0 ? <Chip tone="plain">No field changes</Chip> : null}
              </div>
              {diff.unchangedCount > 0 && totalDeltaRows > 0 ? (
                <button
                  type="button"
                  onClick={() => setShowUnchanged((v) => !v)}
                  className="font-medium text-plot underline-offset-2 hover:underline"
                >
                  {showUnchanged
                    ? 'Hide unchanged fields'
                    : `Show ${countOf(diff.unchangedCount, 'unchanged field', 'unchanged fields')}`}
                </button>
              ) : null}
            </div>

            <div className="overflow-x-auto rounded-xl border border-line bg-card">
              <table className="w-full border-collapse text-left text-caption">
                <thead>
                  <tr className="border-b border-line bg-head text-muted">
                    <th scope="col" className="px-3 py-2 font-semibold">
                      Field
                    </th>
                    <th scope="col" className="px-3 py-2 font-semibold">
                      Before
                    </th>
                    <th scope="col" className="px-3 py-2 font-semibold">
                      After
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {visibleRows.map((row) => (
                    <tr
                      key={row.field}
                      data-change-type={row.changeType}
                      className={cn(
                        row.changeType === 'added' && 'bg-good-soft/50',
                        row.changeType === 'removed' && 'bg-bad-soft/50',
                        row.changeType === 'changed' && 'bg-warn-soft/45',
                      )}
                    >
                      <th scope="row" className="px-3 py-2 align-top font-code font-medium whitespace-nowrap text-ink">
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            aria-hidden="true"
                            className={cn(
                              'inline-block size-1.5 shrink-0 rounded-full',
                              row.changeType === 'added'
                                ? 'bg-[var(--good-fill)]'
                                : row.changeType === 'removed'
                                  ? 'bg-[var(--bad-fill)]'
                                  : row.changeType === 'changed'
                                    ? 'bg-[var(--warn-fill)]'
                                    : 'bg-[var(--viz-0)]',
                            )}
                          />
                          {row.field}
                        </span>
                      </th>
                      <td
                        className={cn(
                          'max-w-[320px] px-3 py-2 align-top font-code break-all',
                          row.changeType === 'removed'
                            ? 'text-bad line-through'
                            : row.changeType === 'changed'
                              ? 'text-mid'
                              : 'text-muted',
                        )}
                      >
                        {row.before}
                      </td>
                      <td
                        className={cn(
                          'max-w-[320px] px-3 py-2 align-top font-code break-all',
                          row.changeType === 'added'
                            ? 'font-semibold text-good'
                            : row.changeType === 'changed'
                              ? 'font-semibold text-ink'
                              : 'text-muted',
                        )}
                      >
                        {row.after}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )
      ) : null}
    </div>
  );
}
