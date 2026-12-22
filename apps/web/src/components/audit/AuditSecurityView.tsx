import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  describeSecurityFinding,
  pickPrimarySecurityFindingCode,
  type ModelArmorVerdict,
  type ModelCatalogEntry,
  type SocAuditEvent,
  type SocTriageStatus,
} from '@agy/shared';
import { ExternalLink, RefreshCw, Search, X } from 'lucide-react';
import {
  ApiError,
  enforceSocRetention,
  exportSocAuditUrl,
  getSocLogDetail,
  getSocLogsPage,
  updateSocTriage,
} from '../../api/client';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import { formatDateTime } from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { ModelArmorVerdictTag, StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { Dialog } from '../ui/Dialog';
import { MenuButton, type MenuItem } from '../ui/Menu';
import { EmptyNote, FactList, LoadError, Skeleton } from '../ui/Page';
import {
  AUDIT_TIME_RANGES,
  HighlightedRedactedText,
  buildModelNameMap,
  computeAuditFromIso,
  parseAuditTimeRange,
  resolveFriendlyModelName,
} from './auditUtils';

const TRIAGE_OPTIONS: ReadonlyArray<{ value: SocTriageStatus; label: string }> = [
  { value: 'open', label: 'Open' },
  { value: 'investigating', label: 'Investigating' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'false_positive', label: 'False positive' },
];

function parseVerdict(raw: string | undefined): '' | ModelArmorVerdict {
  const upper = (raw ?? '').toUpperCase();
  if (upper === 'BLOCKED' || upper === 'MASKED' || upper === 'PASS') {
    return upper as ModelArmorVerdict;
  }
  return '';
}

function parseTriageFilter(raw: string | undefined): '' | SocTriageStatus {
  if (raw === 'open' || raw === 'investigating' || raw === 'resolved' || raw === 'false_positive') {
    return raw;
  }
  return '';
}

function triageBadgeSpec(status: SocTriageStatus): {
  label: string;
  tone: 'alert' | 'cobalt' | 'healthy' | 'neutral';
} {
  switch (status) {
    case 'investigating':
      return { label: 'Investigating', tone: 'cobalt' };
    case 'resolved':
      return { label: 'Resolved', tone: 'healthy' };
    case 'false_positive':
      return { label: 'False positive', tone: 'neutral' };
    case 'open':
    default:
      return { label: 'Open', tone: 'alert' };
  }
}

function describeEventHeadline(item: SocAuditEvent): {
  title: string;
  explanation: string;
  extraCount: number;
} {
  if (item.modelArmorVerdict === 'PASS' && item.detectedFindings.length === 0) {
    return {
      title: 'Prompt checked and passed',
      explanation: 'Model Armor inspected this prompt and found no blocked or masked items.',
      extraCount: 0,
    };
  }
  const primaryCode = pickPrimarySecurityFindingCode(
    item.detectedFindings,
    item.modelArmorVerdict,
  );
  const translated = describeSecurityFinding(primaryCode);
  const title =
    item.modelArmorVerdict === 'BLOCKED'
      ? (translated.blockedSingleTitle ?? translated.singleTitle)
      : translated.singleTitle;
  const uniqueCodes = new Set(item.detectedFindings.map((c) => c.trim().toUpperCase()).filter(Boolean));
  return {
    title,
    explanation: translated.explanation,
    extraCount: Math.max(0, uniqueCodes.size - 1),
  };
}

export interface AuditSecurityViewProps {
  models: readonly ModelCatalogEntry[];
}

export function AuditSecurityView({ models }: AuditSecurityViewProps) {
  const { route, setParams } = useRoute();
  const { capabilities, can, role, tree, refreshInbox } = useSession();
  const { pushToast } = useToast();

  const urlQ = route.params.q ?? '';
  const verdictFilter = parseVerdict(route.params.kind);
  const triageFilter = parseTriageFilter(route.params.status);
  const timeRange = parseAuditTimeRange(route.params.range, '7d');
  const buFilter = route.params.scopeType === 'bu' ? (route.params.scopeId ?? '') : '';
  const selectedAuditId = route.params.item ?? null;

  const [searchInput, setSearchInput] = useState(urlQ);
  const debounceRef = useRef<number | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [reloadTick, setReloadTick] = useState(0);

  const [events, setEvents] = useState<SocAuditEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);

  // Detail drawer state (calling getSocLogDetail stays audited on the server)
  const [detail, setDetail] = useState<SocAuditEvent | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [draftStatus, setDraftStatus] = useState<SocTriageStatus>('open');
  const [draftAssignee, setDraftAssignee] = useState('');
  const [draftTicketUrl, setDraftTicketUrl] = useState('');
  const [draftNote, setDraftNote] = useState('');
  const [savingTriage, setSavingTriage] = useState(false);

  const [confirmRetentionOpen, setConfirmRetentionOpen] = useState(false);
  const [enforcingRetention, setEnforcingRetention] = useState(false);
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);

  const socDisabled = capabilities.socViewerEnabled === false;
  const canTriage = can.canTriageSocAudit;
  const isOrgAdmin = !role || role === 'org_admin';
  const retentionDays = capabilities.deployedPromptAuditRetentionDays ?? 90;
  const modelNames = useMemo(() => buildModelNameMap(models), [models]);

  const buOptions = useMemo(
    () => (tree?.organizations?.[0]?.businessUnits ?? []).filter((b) => b.active),
    [tree],
  );
  const showBuFilter = buOptions.length > 1 && (role === 'org_admin' || role === 'security_auditor' || !role);

  useEffect(() => {
    setSearchInput(urlQ);
  }, [urlQ]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    };
  }, []);

  useEffect(() => {
    setPage(1);
  }, [urlQ, verdictFilter, triageFilter, timeRange, buFilter]);

  // Fetch security findings page once per filter/page change
  useEffect(() => {
    if (socDisabled) {
      setEvents([]);
      setTotal(0);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    setForbidden(false);
    getSocLogsPage({
      buId: buFilter || undefined,
      verdict: verdictFilter || undefined,
      triageStatus: triageFilter || undefined,
      search: urlQ || undefined,
      from: computeAuditFromIso(timeRange),
      page,
      limit: pageSize,
    })
      .then((res) => {
        if (!active) return;
        setEvents(res.events);
        setTotal(res.total);
      })
      .catch((err) => {
        if (!active) return;
        if (err instanceof ApiError && err.status === 403) {
          setForbidden(true);
          setEvents([]);
          setTotal(0);
        } else {
          setError(err instanceof Error ? err.message : 'Unable to load security findings.');
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [socDisabled, buFilter, verdictFilter, triageFilter, urlQ, timeRange, page, pageSize, reloadTick]);

  // Fetch audited finding detail whenever `?item=` changes
  useEffect(() => {
    if (!selectedAuditId) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    let active = true;
    setDetailLoading(true);
    setDetailError(null);
    getSocLogDetail(selectedAuditId)
      .then((full) => {
        if (!active) return;
        setDetail(full);
        setDraftStatus(full.triage?.triageStatus ?? 'open');
        setDraftAssignee(full.triage?.assigneeEmail ?? '');
        setDraftTicketUrl(full.triage?.ticketUrl ?? '');
        setDraftNote(full.triage?.resolutionNote ?? '');
      })
      .catch((err) => {
        if (!active) return;
        setDetail(null);
        setDetailError(err instanceof Error ? err.message : 'Unable to load finding details.');
      })
      .finally(() => {
        if (active) setDetailLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedAuditId]);

  const handleSearchChange = useCallback(
    (next: string) => {
      setSearchInput(next);
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      debounceRef.current = window.setTimeout(() => {
        setParams({ q: next.trim() || undefined }, { replace: true });
      }, 220);
    },
    [setParams],
  );

  const openFinding = useCallback(
    (auditId: string) => {
      setParams({ item: auditId }, { replace: false });
    },
    [setParams],
  );

  const closeFinding = useCallback(() => {
    setParams({ item: undefined }, { replace: true });
  }, [setParams]);

  async function handleSaveTriage(e: React.FormEvent) {
    e.preventDefault();
    if (!detail || !canTriage) return;
    setSavingTriage(true);
    try {
      const updated = await updateSocTriage(detail.auditId, {
        triageStatus: draftStatus,
        assigneeEmail: draftAssignee.trim() || null,
        ticketUrl: draftTicketUrl.trim() || null,
        resolutionNote: draftNote.trim() || null,
      });
      setDetail((prev) => (prev ? { ...prev, triage: updated } : prev));
      setEvents((prev) =>
        prev.map((ev) => (ev.auditId === detail.auditId ? { ...ev, triage: updated } : ev)),
      );
      pushToast({
        variant: 'success',
        title: `Marked finding as ${triageBadgeSpec(draftStatus).label.toLowerCase()}`,
      });
      refreshInbox();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not save case status',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setSavingTriage(false);
    }
  }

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
          res.message ??
          `Removed ${purged.toLocaleString('en-US')} records older than ${res.retentionDays ?? retentionDays} days.`,
      });
      setReloadTick((t) => t + 1);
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

  const exportUrl = useMemo(
    () =>
      exportSocAuditUrl({
        buId: buFilter || undefined,
        verdict: verdictFilter || undefined,
        triageStatus: triageFilter || undefined,
        search: urlQ || undefined,
        from: computeAuditFromIso(timeRange),
      }),
    [buFilter, verdictFilter, triageFilter, urlQ, timeRange],
  );

  const actionMenuItems: MenuItem[] = useMemo(() => {
    const items: MenuItem[] = [
      {
        id: 'export-json',
        label: 'Export JSON',
        hint: 'Download redacted findings matching your filters',
        href: exportUrl,
        disabled: socDisabled || forbidden || events.length === 0,
      },
    ];
    if (isOrgAdmin && !socDisabled && !forbidden) {
      items.push({
        id: 'enforce-retention',
        label: 'Delete expired records now',
        hint: `Removes entries older than ${retentionDays} days`,
        onSelect: () => setConfirmRetentionOpen(true),
      });
    }
    return items;
  }, [exportUrl, socDisabled, forbidden, events.length, isOrgAdmin, retentionDays]);

  const hasFilters = Boolean(urlQ || verdictFilter || triageFilter || buFilter);

  if (socDisabled) {
    return (
      <EmptyNote
        title="Security findings viewer is turned off"
        body="Redacted prompt inspection is disabled in this environment. Request metadata remains available under Costs."
      />
    );
  }

  if (forbidden) {
    return (
      <EmptyNote
        title="Restricted to security auditors and admins"
        body="Only organization admins, unit admins, and security auditors can inspect redacted security findings."
      />
    );
  }

  const detailHeadline = detail ? describeEventHeadline(detail) : null;

  return (
    <div className="space-y-5" data-testid="audit-security-view">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <p className="max-w-[74ch] text-body text-mid">
          Prompts flagged or blocked by Model Armor, with sensitive values redacted before storage.
          Opening a finding records an audit entry. Retained for{' '}
          <span className="font-mono-tabular text-ink" data-testid="soc-retention-days">
            {retentionDays} days
          </span>
          .
        </p>
        <MenuButton label="Export" items={actionMenuItems} testId="audit-security-export-menu" />
      </div>

      {/* Filter toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Time range"
            className="inline-flex h-10 sm:h-9 items-center rounded-lg border border-line bg-well p-0.5"
          >
            {AUDIT_TIME_RANGES.map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={timeRange === opt.id}
                onClick={() =>
                  setParams({ range: opt.id === '7d' ? undefined : opt.id }, { replace: true })
                }
                className={`rounded-md px-2.5 py-1 text-small font-medium transition-colors ${
                  timeRange === opt.id
                    ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                    : 'text-mid hover:text-ink'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-48">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <input
              type="text"
              data-testid="audit-search-input"
              aria-label="Search security findings by person or model"
              value={searchInput}
              onChange={(e) => handleSearchChange(e.target.value)}
              placeholder="Search person or model…"
              className="preline-search-soft h-10 sm:h-9 pr-8 pl-8 text-small"
            />
            {searchInput ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => handleSearchChange('')}
                className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <select
            aria-label="Filter by outcome"
            value={verdictFilter}
            onChange={(e) =>
              setParams({ kind: e.target.value || undefined }, { replace: true })
            }
            className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none"
          >
            <option value="">All outcomes</option>
            <option value="BLOCKED">Blocked</option>
            <option value="MASKED">Masked</option>
            <option value="PASS">Passed</option>
          </select>

          <select
            aria-label="Filter by review status"
            value={triageFilter}
            onChange={(e) =>
              setParams({ status: e.target.value || undefined }, { replace: true })
            }
            className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none"
          >
            <option value="">All review statuses</option>
            {TRIAGE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          {showBuFilter ? (
            <select
              aria-label="Filter by business unit"
              value={buFilter}
              onChange={(e) => {
                const next = e.target.value;
                setParams(
                  next
                    ? { scopeType: 'bu', scopeId: next }
                    : { scopeType: undefined, scopeId: undefined },
                  { replace: true },
                );
              }}
              className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none"
            >
              <option value="">All units</option>
              {buOptions.map((b) => (
                <option key={b.buId} value={b.buId}>
                  {b.name}
                </option>
              ))}
            </select>
          ) : null}

          {hasFilters ? (
            <button
              type="button"
              onClick={() => {
                setSearchInput('');
                setParams(
                  {
                    q: undefined,
                    kind: undefined,
                    status: undefined,
                    scopeType: undefined,
                    scopeId: undefined,
                  },
                  { replace: true },
                );
              }}
              className="ledger-btn-secondary h-10 sm:h-9 px-3 py-1"
            >
              Clear filters
            </button>
          ) : null}
        </div>

        <button
          type="button"
          onClick={() => setReloadTick((t) => t + 1)}
          disabled={loading}
          className="ledger-btn-secondary h-10 sm:h-9"
        >
          <RefreshCw
            className={`size-3.5 ${loading ? 'animate-spin' : ''}`}
            strokeWidth={1.75}
            aria-hidden="true"
          />
          Refresh
        </button>
      </div>

      {/* Table */}
      {error ? (
        <LoadError
          what="Security findings"
          detail={error}
          onRetry={() => setReloadTick((t) => t + 1)}
        />
      ) : loading && events.length === 0 ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-72 w-full" />
        </div>
      ) : events.length === 0 ? (
        <EmptyNote
          title={hasFilters ? 'No findings match these filters' : 'No security findings in this period'}
          body="Prompts masked or blocked by Model Armor appear here with sensitive values redacted."
          action={
            hasFilters || timeRange !== 'all' ? (
              <button
                type="button"
                onClick={() => {
                  setSearchInput('');
                  setParams(
                    {
                      q: undefined,
                      kind: undefined,
                      status: undefined,
                      range: 'all',
                      scopeType: undefined,
                      scopeId: undefined,
                    },
                    { replace: true },
                  );
                }}
                className="ledger-btn-secondary"
              >
                Show all time
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-card">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] border-collapse text-left text-body">
              <thead>
                <tr>
                  <th scope="col" className="ledger-th">Time</th>
                  <th scope="col" className="ledger-th">Finding</th>
                  <th scope="col" className="ledger-th">Person</th>
                  <th scope="col" className="ledger-th">Model</th>
                  <th scope="col" className="ledger-th">Outcome</th>
                  <th scope="col" className="ledger-th">Status</th>
                  <th scope="col" className="ledger-th text-right">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {events.map((item) => {
                  const headline = describeEventHeadline(item);
                  const triageStatus: SocTriageStatus = item.triage?.triageStatus ?? 'open';
                  const triageSpec = triageBadgeSpec(triageStatus);
                  const friendlyModel = resolveFriendlyModelName(item.servedModel, modelNames);

                  return (
                    <tr
                      key={item.auditId}
                      data-testid={`soc-card-${item.auditId}`}
                      className="transition-colors hover:bg-surface-hover"
                    >
                      <td className="px-3.5 py-3 font-mono-tabular text-small text-muted whitespace-nowrap">
                        {formatDateTime(item.eventTs)}
                      </td>
                      <td className="px-3.5 py-3">
                        <p className="font-medium text-ink">
                          {headline.title}
                          {headline.extraCount > 0 ? (
                            <span className="ml-1.5 text-small font-normal text-muted">
                              +{headline.extraCount} more
                            </span>
                          ) : null}
                        </p>
                        {item.triage?.resolutionNote ? (
                          <p
                            className="mt-0.5 max-w-[320px] truncate text-small text-muted"
                            title={item.triage.resolutionNote}
                          >
                            {item.triage.resolutionNote}
                          </p>
                        ) : null}
                      </td>
                      <td className="max-w-[210px] px-3.5 py-3">
                        <span
                          className="block truncate text-small text-ink"
                          title={item.userEmail}
                        >
                          {item.userEmail}
                        </span>
                      </td>
                      <td className="px-3.5 py-3 text-small text-mid whitespace-nowrap">
                        {friendlyModel}
                      </td>
                      <td className="px-3.5 py-3 whitespace-nowrap">
                        <ModelArmorVerdictTag verdict={item.modelArmorVerdict} />
                      </td>
                      <td className="px-3.5 py-3 whitespace-nowrap">
                        <StatusTag label={triageSpec.label} tone={triageSpec.tone} />
                      </td>
                      <td className="px-3.5 py-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          data-testid={`open-finding-${item.auditId}`}
                          onClick={() => openFinding(item.auditId)}
                          className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small"
                        >
                          Inspect
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {total > pageSize || page > 1 ? (
            <PaginationBar
              page={page}
              pageSize={pageSize}
              total={total}
              totalPages={Math.max(1, Math.ceil(total / pageSize))}
              itemLabel="findings"
              onPageChange={setPage}
              onPageSizeChange={(sz) => {
                setPageSize(sz);
                setPage(1);
              }}
            />
          ) : null}
        </div>
      )}

      {/* Finding detail SlideOverDrawer (calls getSocLogDetail, audited server-side) */}
      <SlideOverDrawer
        open={selectedAuditId !== null}
        onClose={closeFinding}
        title={detailHeadline ? detailHeadline.title : 'Security finding'}
        subtitle={
          detail
            ? `${detail.userEmail} · ${formatDateTime(detail.eventTs)}`
            : 'Loading redacted record…'
        }
        widthClass="max-w-2xl"
        testId="audit-finding-detail-drawer"
      >
        {detailLoading && !detail ? (
          <div className="space-y-4" aria-busy="true">
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-44 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
        ) : detailError && !detail ? (
          <LoadError
            what="Finding details"
            detail={detailError}
            onRetry={() => {
              if (!selectedAuditId) return;
              setDetailLoading(true);
              setDetailError(null);
              getSocLogDetail(selectedAuditId)
                .then((full) => setDetail(full))
                .catch((err) =>
                  setDetailError(err instanceof Error ? err.message : 'Unable to load finding.'),
                )
                .finally(() => setDetailLoading(false));
            }}
          />
        ) : detail && detailHeadline ? (
          <div className="space-y-6">
            <p className="text-body text-mid">{detailHeadline.explanation}</p>

            <FactList
              items={[
                { label: 'Person', value: detail.userEmail },
                { label: 'Model', value: resolveFriendlyModelName(detail.servedModel, modelNames) },
                { label: 'Outcome', value: <ModelArmorVerdictTag verdict={detail.modelArmorVerdict} /> },
                { label: 'Time', value: formatDateTime(detail.eventTs) },
                ...(detail.detectedFindings.length > 0
                  ? [
                      {
                        label: 'Detected types',
                        value: detail.detectedFindings
                          .map((code) => describeSecurityFinding(code).shortLabel)
                          .join(', '),
                      },
                    ]
                  : []),
              ]}
            />

            {detail.traceId ? (
              <div>
                <button
                  type="button"
                  onClick={() => setSelectedTraceId(detail.traceId)}
                  className="ledger-btn-secondary h-9"
                >
                  Inspect request trace
                </button>
              </div>
            ) : null}

            {/* Redacted prompt & response */}
            <div className="space-y-4 border-t border-line pt-5">
              <div>
                <h3 className="text-small font-semibold text-ink">Redacted prompt</h3>
                <div className="mt-1.5 max-h-60 overflow-auto rounded-lg border border-line bg-paper p-3 font-code text-caption leading-relaxed text-ink whitespace-pre-wrap">
                  <HighlightedRedactedText text={detail.redactedPromptJson} />
                </div>
              </div>
              <div>
                <h3 className="text-small font-semibold text-ink">Redacted response</h3>
                <div className="mt-1.5 max-h-52 overflow-auto rounded-lg border border-line bg-paper p-3 font-code text-caption leading-relaxed text-ink whitespace-pre-wrap">
                  <HighlightedRedactedText text={detail.redactedResponseText} />
                </div>
              </div>
            </div>

            {/* Triage status and case notes */}
            <div className="space-y-4 border-t border-line pt-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-body font-semibold text-ink">Review status and case notes</h3>
                {detail.triage?.ticketUrl ? (
                  <a
                    href={detail.triage.ticketUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-small font-medium text-plot hover:underline"
                  >
                    Open ticket
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                  </a>
                ) : null}
              </div>

              {canTriage ? (
                <form onSubmit={handleSaveTriage} className="space-y-4">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div>
                      <label htmlFor="finding-triage-status" className="ledger-label">
                        Status
                      </label>
                      <select
                        id="finding-triage-status"
                        data-testid={`soc-triage-select-${detail.auditId}`}
                        value={draftStatus}
                        onChange={(e) => setDraftStatus(e.target.value as SocTriageStatus)}
                        className="ledger-input"
                      >
                        {TRIAGE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="finding-triage-assignee" className="ledger-label">
                        Assignee email (optional)
                      </label>
                      <input
                        id="finding-triage-assignee"
                        type="email"
                        placeholder="analyst@company.com"
                        value={draftAssignee}
                        onChange={(e) => setDraftAssignee(e.target.value)}
                        className="ledger-input"
                      />
                    </div>
                  </div>

                  <div>
                    <label htmlFor="finding-triage-ticket" className="ledger-label">
                      Ticket link (optional)
                    </label>
                    <input
                      id="finding-triage-ticket"
                      type="url"
                      placeholder="https://issues.company.com/SEC-42"
                      value={draftTicketUrl}
                      onChange={(e) => setDraftTicketUrl(e.target.value)}
                      className="ledger-input font-code"
                    />
                  </div>

                  <div>
                    <label htmlFor="finding-triage-note" className="ledger-label">
                      Case notes (optional)
                    </label>
                    <textarea
                      id="finding-triage-note"
                      rows={3}
                      maxLength={2000}
                      placeholder="Record what was checked or why this case was closed."
                      value={draftNote}
                      onChange={(e) => setDraftNote(e.target.value)}
                      className="ledger-input"
                    />
                  </div>

                  <div className="flex items-center justify-between gap-3">
                    {detail.triage ? (
                      <p className="text-caption text-muted">
                        Last updated {formatDateTime(detail.triage.updatedAt)} by{' '}
                        {detail.triage.updatedBy}
                      </p>
                    ) : (
                      <span />
                    )}
                    <button
                      type="submit"
                      disabled={savingTriage}
                      className="ledger-btn-primary"
                    >
                      {savingTriage ? 'Saving…' : 'Save case notes'}
                    </button>
                  </div>
                </form>
              ) : (
                <p className="text-small text-muted">
                  Current status: {triageBadgeSpec(detail.triage?.triageStatus ?? 'open').label}.
                  {detail.triage?.resolutionNote ? ` Note: ${detail.triage.resolutionNote}` : ''}
                </p>
              )}
            </div>
          </div>
        ) : null}
      </SlideOverDrawer>

      {/* Confirm retention enforcement dialog */}
      {confirmRetentionOpen ? (
        <Dialog
          title="Delete expired security findings?"
          busy={enforcingRetention}
          onClose={() => setConfirmRetentionOpen(false)}
          testId="confirm-soc-retention-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={enforcingRetention}
                onClick={() => setConfirmRetentionOpen(false)}
                className="ledger-btn-secondary"
              >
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
            <strong className="font-mono-tabular font-semibold text-ink">
              {retentionDays} days
            </strong>
            . Records inside the retention window are untouched.
          </p>
        </Dialog>
      ) : null}

      <TraceWaterfallDrawer
        traceId={selectedTraceId}
        onClose={() => setSelectedTraceId(null)}
      />
    </div>
  );
}
