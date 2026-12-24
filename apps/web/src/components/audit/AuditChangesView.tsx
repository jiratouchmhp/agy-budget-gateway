import { useState } from 'react';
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
import { ChevronDown, Cpu, KeyRound, Settings, UserPen, Users, Wallet, type LucideIcon } from 'lucide-react';
import { exportAdminAuditUrl, getAdminAuditLogs } from '../../api/client';
import { getSeries } from '../../api/series';
import { cn } from '../../utils/cn';
import { formatRoleLabel } from '../../utils/format';
import { sanitizePlainText } from '../finops/finopsFormat';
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
import { AuditTopRow, FilterRow, FilterSelect, RefreshButton, UnitFilter } from './AuditControls';
import { DayChartCard } from './DayChartCard';
import { BadgedFace, Timeline, TimelineRow, TimelineSkeleton } from './Timeline';
import { SERIES_RANGE, auditWindow, dayOf, formatAdminActionLabel, formatAdminTargetType, nameFromEmail } from './auditUtils';
import { useAuditFilters, usePage } from './useAuditFilters';

const KINDS: Record<AdminChangeKind, { icon: LucideIcon; color: string }> = {
  budgets: { icon: Wallet, color: 'var(--viz-1)' },
  people: { icon: Users, color: 'var(--viz-2)' },
  access: { icon: KeyRound, color: 'var(--viz-3)' },
  models: { icon: Cpu, color: 'var(--viz-4)' },
  other: { icon: Settings, color: 'var(--viz-0)' },
};

export function AuditChangesView() {
  const filters = useAuditFilters('30d');
  const { q, range, day, unitId, timeZone } = filters;
  const kind = ADMIN_CHANGE_KINDS.find((k) => k === filters.kind) ?? null;

  const [pageSize, setPageSize] = useState(25);
  const filterKey = JSON.stringify([q, kind, range, day, unitId, timeZone]);
  const [page, setPage] = usePage(filterKey);
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());

  const query = { buId: unitId || undefined, kind: kind ?? undefined, search: q || undefined, ...auditWindow(range, day, timeZone) };
  const list = useLoad(
    filters.ready ? JSON.stringify([filterKey, page, pageSize]) : null,
    () => getAdminAuditLogs({ ...query, page, limit: pageSize }),
    'The admin changes could not be read.',
    true,
  );
  const chart = useLoad(
    `${range}:${unitId}`,
    (signal) => getSeries(['activity_by_day'], { range: SERIES_RANGE[range], ...(unitId ? { scopeType: 'bu', scopeId: unitId } : {}) }, signal),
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
            label="Export"
            testId="audit-changes-export-menu"
            items={[
              { id: 'csv', label: 'Export CSV', hint: 'For a spreadsheet, matching your filters', href: exportAdminAuditUrl('csv', query), disabled: events.length === 0 },
              { id: 'ndjson', label: 'Export NDJSON', hint: 'One JSON record per line, for log tools', href: exportAdminAuditUrl('ndjson', query), disabled: events.length === 0 },
            ]}
          />
        </div>
      </AuditTopRow>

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
              info="Changes to budgets, people, access, models and settings. They are kept for good. Select a color or a day to see only those in the list."
              loading={chart.loading}
              error={chartError}
              onRetry={chart.reload}
            />
            <Card
              span={4}
              wide
              icon={UserPen}
              title="Who made them"
              finding={people ? describeChangePeople({ total: people.total, top: topPeople }, inChart) : null}
              info="Select a person to see only their changes. Scheduled jobs appear under their own name."
            >
              {chartError ? null : !people || !activity ? (
                <Skeleton className="h-[200px] w-full" />
              ) : (
                <>
                <ul data-viz="bar-list" aria-label="Changes by person" className="-my-1">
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
                      {countOf(people.total - topPeople.length, 'other person', 'other people')}, {countOf(restCount, 'change', 'changes')}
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
          finding={list.data && total > 0 ? `**${countOf(total, 'change', 'changes')}**${filters.hasFilters ? ' match' : ', newest first'}.` : null}
        >
          {list.data && total === 0 && !filters.hasFilters ? null : (
          <FilterRow filters={filters}>
            <SearchBox
              value={q}
              onChange={(next) => filters.set({ q: next || undefined })}
              label="Search admin changes by person, action, or summary"
              placeholder="Search email or change…"
              testId="audit-changes-search"
            />
            <FilterSelect
              label="Filter by kind of change"
              value={kind ?? ''}
              options={[{ value: '', label: 'All changes' }, ...ADMIN_CHANGE_KINDS.map((k) => ({ value: k, label: ADMIN_CHANGE_KIND_LABELS[k] }))]}
              onChange={(next) => filters.set({ kind: next })}
            />
            <UnitFilter filters={filters} />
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
              scene={filters.hasFilters ? 'search' : 'list'}
              title={filters.hasFilters ? 'Nothing matches these filters' : range === 'all' ? 'No changes yet' : 'No changes in this period'}
              detail="Changes to budgets, roles, models, sign-in and access appear here."
              action={
                filters.hasFilters || range !== 'all' ? (
                  <button type="button" onClick={() => filters.clear({ range: 'all' })} className="ledger-btn-secondary">
                    Show all time
                  </button>
                ) : undefined
              }
            />
          ) : (
            <Timeline label="Admin changes" items={events} dayFor={(e) => dayOf(e.eventTs, timeZone)} timeZone={timeZone} busy={list.loading}>
              {(event) => (
                <ChangeRow key={event.auditId} event={event} hasButtons={events.some(hasDetails)} timeZone={timeZone} isOpen={openIds.has(event.auditId)} onToggle={() => toggle(event.auditId)} />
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
function ChangeRow({ event, hasButtons, timeZone, isOpen, onToggle }: { event: AdminAuditEvent; hasButtons: boolean; timeZone: string; isOpen: boolean; onToggle: () => void }) {
  const name = event.actorName ?? nameFromEmail(event.actorEmail);
  return (
    <TimelineRow
      testId={`admin-audit-row-${event.auditId}`}
      lead={<BadgedFace name={name} icon={KINDS[adminChangeKindOf(event.action)].icon} />}
      title={sanitizePlainText(event.summary) || `${formatAdminTargetType(event.targetType)} ${event.targetId}`}
      sub={
        <span title={event.actorEmail}>
          {name}
          {event.actorRole ? ` · ${formatRoleLabel(event.actorRole)}` : ''}
        </span>
      }
      aside={
        <Chip title={`${formatAdminTargetType(event.targetType)}: ${event.action}`} className="shrink-0">
          {formatAdminActionLabel(event.action)}
        </Chip>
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
      below={isOpen ? <ChangeDetails event={event} /> : null}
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

function ChangeDetails({ event }: { event: AdminAuditEvent }) {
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
  return (
    <div data-testid={`admin-audit-detail-${event.auditId}`} className="anim-fade space-y-3 bg-paper/70 px-[18px] py-4 text-small">
      <dl className="flex flex-wrap gap-x-5 gap-y-1 text-caption text-muted">
        {facts.map(([label, value]) => (
          <div key={label} className="flex min-w-0 gap-1">
            <dt>{label}:</dt>
            <dd className="min-w-0 font-mono-tabular font-semibold break-all text-ink">{value}</dd>
          </div>
        ))}
      </dl>
      {states.length > 0 ? (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {states.map(([label, json]) => (
            <div key={label} className="min-w-0">
              <p className="mb-1 text-caption font-semibold text-muted">{label}</p>
              <pre className="max-h-48 overflow-auto rounded-lg border border-line bg-card p-3 font-code text-caption whitespace-pre-wrap text-ink">{prettyJson(json)}</pre>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
