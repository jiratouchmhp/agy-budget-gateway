import { useMemo, useState } from 'react';
import {
  countOf,
  describeFindingKinds,
  describeRecordDays,
  type ModelArmorVerdict,
  type ModelCatalogEntry,
  type SocAuditEvent,
  type SocCaseTriage,
  type SocTriageStatus,
} from '@agy/shared';
import { Fingerprint, ScrollText } from 'lucide-react';
import { ApiError, enforceSocRetention, exportSocAuditUrl, getSocLogsPage } from '../../api/client';
import { getSeries } from '../../api/series';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { PaginationBar } from '../PaginationBar';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { BarList } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { EmptyArt } from '../ui/EmptyArt';
import { MenuButton, type MenuItem } from '../ui/Menu';
import { LoadError, Skeleton } from '../ui/Page';
import { SearchBox } from '../ui/SearchBox';
import { useLoad } from '../ui/useLoad';
import { AuditTopRow, FilterRow, FilterSelect, RefreshButton, UnitFilter } from './AuditControls';
import { DayChartCard } from './DayChartCard';
import { SecurityFindingDrawer } from './SecurityFindingDrawer';
import { Timeline, TimelineRow, TimelineSkeleton } from './Timeline';
import { SERIES_RANGE, auditWindow, buildModelNameMap, dayOf, nameFromEmail, resolveFriendlyModelName } from './auditUtils';
import { TRIAGE_OPTIONS, describeFindingEvent, kindOf, triageLabel } from './securityText';
import { useAuditFilters, usePage } from './useAuditFilters';

const HIDDEN_COLOR = 'var(--viz-3)';
const BLOCKED_COLOR = 'var(--bad-fill)';

const parseVerdict = (raw: string): ModelArmorVerdict | undefined => {
  const upper = raw.toUpperCase();
  return upper === 'BLOCKED' || upper === 'MASKED' || upper === 'PASS' ? upper : undefined;
};
const parseTriage = (raw: string): SocTriageStatus | undefined => TRIAGE_OPTIONS.find((o) => o.value === raw)?.value;

export function AuditSecurityView({ models }: { models: readonly ModelCatalogEntry[] }) {
  const { route, setParams } = useRoute();
  const { capabilities, role, refreshInbox } = useSession();
  const { pushToast } = useToast();
  const filters = useAuditFilters('7d');
  const { timeZone, range, day, q, unitId } = filters;
  const verdict = parseVerdict(filters.kind);
  const triageStatus = parseTriage(filters.status);

  const isOff = capabilities.socViewerEnabled === false;
  const isOrgAdmin = !role || role === 'org_admin';
  const retentionDays = capabilities.deployedPromptAuditRetentionDays ?? 90;
  const modelNames = useMemo(() => buildModelNameMap(models), [models]);

  const [pageSize, setPageSize] = useState(25);
  const filterKey = JSON.stringify([q, verdict, triageStatus, range, day, unitId, timeZone]);
  const [page, setPage] = usePage(filterKey);
  const [forbidden, setForbidden] = useState(false);
  // Reviews saved here, so that the list shows them without being read again.
  const [saved, setSaved] = useState<Record<string, SocCaseTriage>>({});

  const query = { buId: unitId || undefined, verdict, triageStatus, search: q || undefined, ...auditWindow(range, day, timeZone) };
  const list = useLoad(
    isOff || !filters.ready ? null : JSON.stringify([filterKey, page, pageSize]),
    () =>
      getSocLogsPage({ ...query, page, limit: pageSize }).catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 403) setForbidden(true);
        throw err;
      }),
    'The findings could not be read.',
    true,
  );
  const chart = useLoad(
    isOff ? null : `${range}:${unitId}`,
    (signal) => getSeries(['findings_by_day'], { range: SERIES_RANGE[range], ...(unitId ? { scopeType: 'bu', scopeId: unitId } : {}) }, signal),
    'The findings by day could not be read.',
    true,
  );

  const events = list.data?.events ?? [];
  const total = list.data?.total ?? 0;
  const found = chart.data?.findingsByDay;
  const chartError = chart.error ?? (chart.data && !found ? 'The findings by day could not be read.' : null);
  const [hidden, blocked, foundTotal] = useMemo(() => {
    const days = found?.days ?? [];
    const add = (isBlocked: boolean) => days.map((_, i) => (found?.types ?? []).reduce((n, t) => n + (t.blocked === isBlocked ? t.values[i] : 0), 0));
    return [add(false), add(true), (found?.hiddenCount ?? 0) + (found?.blockedCount ?? 0)];
  }, [found]);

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
  if (forbidden) {
    return (
      <Card label="Security findings">
        <EmptyArt scene="list" title="Only for security auditors and admins" detail="Organization admins, unit admins and security auditors can read redacted findings." />
      </Card>
    );
  }

  const menu: MenuItem[] = [
    {
      id: 'export-json',
      label: 'Export JSON',
      hint: 'Redacted findings matching your filters',
      href: exportSocAuditUrl(query),
      disabled: events.length === 0,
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

  const passed = total - foundTotal;
  const isWholePeriod = !filters.hasFilters && range !== '24h' && found !== undefined;
  const listFinding = !list.data || total === 0
    ? null
    : filters.hasFilters
      ? `**${countOf(total, 'prompt', 'prompts')}** match.`
      : isWholePeriod && range !== 'all' && passed > 0
        ? `**${countOf(foundTotal, 'prompt', 'prompts')}** with a finding, ${passed.toLocaleString('en-US')} without.`
        : `**${countOf(total, 'prompt', 'prompts')}**, newest first.`;
  const nothingFound = found !== undefined && foundTotal === 0;

  return (
    <div className="space-y-[18px]" data-testid="audit-security-view">
      <AuditTopRow filters={filters}>
        <div className="ml-auto flex items-center gap-2">
          <RefreshButton
            loading={list.loading}
            onClick={() => {
              list.reload();
              chart.reload();
            }}
          />
          <MenuButton label="Export" items={menu} testId="audit-security-export-menu" />
        </div>
      </AuditTopRow>

      <Grid>
        {nothingFound ? null : (
          <>
            <DayChartCard
              title="Findings by day"
              days={found?.days ?? []}
              series={[
                { id: 'MASKED', label: 'Hidden from the model', values: hidden, color: HIDDEN_COLOR },
                { id: 'BLOCKED', label: 'Blocked', values: blocked, color: BLOCKED_COLOR },
              ]}
              selected={verdict === 'MASKED' || verdict === 'BLOCKED' ? verdict : null}
              onSelect={(id) => filters.set({ kind: id ?? undefined })}
              filters={filters}
              finding={found ? describeRecordDays(found.days, found.days.map((_, i) => hidden[i] + blocked[i]), 'finding', 'findings') : null}
              info="Prompts in which Model Armor found something. Select a color or a day to see only those in the list. Prompts that passed are not in the chart."
              loading={chart.loading}
              error={chartError}
              onRetry={chart.reload}
            />
            <Card
              span={4}
              wide
              icon={Fingerprint}
              title="What was found"
              finding={found ? describeFindingKinds(found) : null}
              info="Each prompt counts once, under its most serious finding. Red bars were blocked."
            >
              {chartError ? null : !found ? (
                <Skeleton className="h-[200px] w-full" />
              ) : (
                <BarList
                  label="Findings by kind"
                  items={found.types.slice(0, 7).map((t) => {
                    const count = t.values.reduce((a, b) => a + b, 0);
                    return {
                      id: `${t.code}:${t.blocked}`,
                      label: `${kindOf(t.code).label}${t.blocked && found.types.some((o) => o.code === t.code && !o.blocked) ? ', blocked' : ''}`,
                      value: count,
                      display: count.toLocaleString('en-US'),
                      right: `${Math.round((100 * count) / foundTotal)}%`,
                      icon: kindOf(t.code).icon,
                      color: t.blocked ? BLOCKED_COLOR : HIDDEN_COLOR,
                    };
                  })}
                />
              )}
            </Card>
          </>
        )}

        <Card flush icon={ScrollText} tone="plain" title="Prompts" finding={listFinding} info="Sensitive values are removed before a prompt is stored. Opening one is recorded in Admin changes.">
          {list.data && total === 0 && !filters.hasFilters ? null : (
          <FilterRow filters={filters}>
            <SearchBox
              value={q}
              onChange={(next) => filters.set({ q: next || undefined })}
              label="Search security findings by person or model"
              placeholder="Search email or model…"
              testId="audit-search-input"
              className="sm:w-52"
            />
            <FilterSelect
              label="Filter by outcome"
              value={verdict ?? ''}
              options={[
                { value: '', label: 'All outcomes' },
                { value: 'BLOCKED', label: 'Blocked' },
                { value: 'MASKED', label: 'Hidden' },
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
            <UnitFilter filters={filters} />
          </FilterRow>
          )}

          {list.error ? (
            <div className="px-[18px] pb-[18px]">
              <LoadError what="Security findings" detail={list.error} onRetry={list.reload} />
            </div>
          ) : !list.data ? (
            <TimelineSkeleton />
          ) : events.length === 0 ? (
            <EmptyArt
              scene={filters.hasFilters ? 'search' : 'done'}
              title={filters.hasFilters ? 'Nothing matches these filters' : 'No findings in this period'}
              detail="Prompts that were hidden or blocked appear here, without the sensitive values."
              action={
                filters.hasFilters || range !== 'all' ? (
                  <button type="button" onClick={() => filters.clear({ range: 'all' })} className="ledger-btn-secondary">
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
                  onOpen={() => setParams({ item: item.auditId }, { replace: false })}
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
        auditId={route.params.item ?? null}
        models={models}
        timeZone={timeZone}
        onClose={() => setParams({ item: undefined }, { replace: true })}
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

function FindingRow({ item, model, timeZone, onOpen }: { item: SocAuditEvent; model: string; timeZone: string; onOpen: () => void }) {
  const what = describeFindingEvent(item);
  const Icon = what.icon;
  const name = item.userName ?? nameFromEmail(item.userEmail);
  const triage = triageLabel(item.triage?.triageStatus ?? 'open');
  const isBlocked = item.modelArmorVerdict === 'BLOCKED';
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
          {name} sent {what.kind ? what.kind.sent : 'a prompt'}
          {what.extraCount > 0 ? <span className="font-normal text-muted"> and {what.extraCount} more</span> : null}
        </span>
      }
      sub={
        <>
          {isBlocked ? `Blocked before ${model} saw it` : what.kind ? `Hidden before ${model} saw it` : `Checked for ${model}, nothing found`}
          {item.triage?.resolutionNote ? ` · ${item.triage.resolutionNote}` : ''}
        </>
      }
      aside={
        <>
          <Chip tone={isBlocked ? 'bad' : 'plain'}>{isBlocked ? 'Blocked' : what.kind ? what.kind.label : 'Passed'}</Chip>
          {what.kind || item.triage ? <StatusTag label={triage.label} tone={triage.tone} /> : null}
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
