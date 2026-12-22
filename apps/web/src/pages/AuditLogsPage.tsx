import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  getRoleCapabilities,
  type AdminAuditEvent,
  type BudgetAlertEvent,
  type BudgetDecision,
  type FinOpsEvent,
  type FinOpsStatusClass,
  type HierarchyTreeResponse,
  type ModelArmorVerdict,
  type OpsCapabilities,
  type ScopeType,
  type SocAuditEvent,
  type SocCaseTriage,
  type SocTriageStatus,
  type ToolCategory,
  type ToolExecutionStatus,
  type ToolTelemetrySource,
  type ToolUsageEvent,
  type UserRole,
} from '@agy/shared';
import {
  Activity,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  ExternalLink,
  History,
  Lock,
  MessageSquare,
  RefreshCw,
  Search,
  ShieldCheck,
  ShieldOff,
  Wrench,
  X,
} from 'lucide-react';
import {
  ApiError,
  acknowledgeAllBudgetAlerts,
  acknowledgeBudgetAlert,
  buildFinOpsExportCsvUrl,
  enforceSocRetention,
  exportAdminAuditUrl,
  exportSocAuditUrl,
  getAdminAuditLogs,
  getBudgetAlerts,
  getFinOpsLogsPage,
  getHierarchy,
  getSocLogDetail,
  getSocLogsPage,
  getToolLogsPage,
  updateSocTriage,
} from '../api/client';
import { AsyncScopePicker, type ScopeSelection } from '../components/AsyncScopePicker';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import { PaginationBar } from '../components/PaginationBar';
import {
  PrelineEmptyState,
  ProportionalSegmentBar,
  type ProportionalSegmentItem,
} from '../components/preline/PrelinePrimitives';
import {
  BudgetDecisionTag,
  ModelArmorVerdictTag,
  StatusTag,
} from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { TraceWaterfallDrawer } from '../components/TraceWaterfallDrawer';
import {
  formatCurrency,
  formatDateTime,
  formatLatency,
  formatScopeLabel,
  formatTokens,
} from '../utils/format';

export type AuditPlane = 'finops' | 'tools' | 'soc' | 'alerts' | 'admin';
type AlertAckFilter = 'all' | 'unacked' | 'acked';
type AuditTimeWindow = '24h' | '7d' | '30d' | 'all';

function formatFinOpsErrorBadge(errorCode: string): string {
  const upper = errorCode.trim().toUpperCase();
  if (
    upper === 'MODEL_ARMOR_PROMPT_BLOCKED' ||
    upper === 'MODEL_ARMOR_BLOCKED' ||
    upper.includes('MODEL_ARMOR')
  ) {
    return 'Model Armor blocked';
  }
  if (upper === 'BUDGET_EXCEEDED' || upper === 'BUDGET_HARD_STOP') {
    return 'Budget hard stop';
  }
  if (upper === 'MODEL_NOT_ALLOWED') {
    return 'Model restricted';
  }
  if (upper === 'CLIENT_ONLY_REQUIRED') {
    return 'Client required';
  }
  const readable = errorCode.trim().toLowerCase().replace(/_/g, ' ');
  return readable ? readable.charAt(0).toUpperCase() + readable.slice(1) : errorCode;
}

const AUDIT_TIME_WINDOWS: Array<{ id: AuditTimeWindow; label: string; hours: number | null }> = [
  { id: '24h', label: '24h', hours: 24 },
  { id: '7d', label: '7d', hours: 24 * 7 },
  { id: '30d', label: '30d', hours: 24 * 30 },
  { id: 'all', label: 'All', hours: null },
];

const SOC_TRIAGE_OPTIONS: Array<{ value: SocTriageStatus; label: string }> = [
  { value: 'open', label: 'Open' },
  { value: 'investigating', label: 'Investigating' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'false_positive', label: 'False Positive' },
];

function socTriageBadgeSpec(status: SocTriageStatus): {
  label: string;
  tone: 'alert' | 'cobalt' | 'healthy' | 'neutral';
} {
  switch (status) {
    case 'investigating':
      return { label: 'Investigating', tone: 'cobalt' };
    case 'resolved':
      return { label: 'Resolved', tone: 'healthy' };
    case 'false_positive':
      return { label: 'False Positive', tone: 'neutral' };
    case 'open':
    default:
      return { label: 'Open', tone: 'alert' };
  }
}

function computeFromIso(windowId: AuditTimeWindow): string | undefined {
  const entry = AUDIT_TIME_WINDOWS.find((w) => w.id === windowId);
  if (!entry || entry.hours === null) return undefined;
  return new Date(Date.now() - entry.hours * 3_600_000).toISOString();
}

// Matches real Cloud DLP InfoType tags (e.g. [US_SOCIAL_SECURITY_NUMBER], [GCP_API_KEY], [PASSPORT]),
// legacy mock tags ([..._REDACTED]), and Model Armor block markers ([BLOCKED_BY_MODEL_ARMOR:...]).
const REDACTION_TOKEN_REGEX =
  /(\[BLOCKED_BY_MODEL_ARMOR:[^\]]+\]|\[(?:PASSPORT|[A-Z][A-Z0-9]*_[A-Z0-9_]+)\])/g;

function isModelArmorBlockToken(part: string): boolean {
  return part.startsWith('[BLOCKED_BY_MODEL_ARMOR:') && part.endsWith(']');
}

function isDlpRedactionToken(part: string): boolean {
  return /^\[(?:PASSPORT|[A-Z][A-Z0-9]*_[A-Z0-9_]+)\]$/.test(part);
}

function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR) before RFC 4180 quoting
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

function HighlightedRedactedText({ text }: { text: string }) {
  const parts = text.split(REDACTION_TOKEN_REGEX);
  return (
    <>
      {parts.map((part, idx) =>
        isModelArmorBlockToken(part) ? (
          <mark
            key={idx}
            className="mx-0.5 rounded border border-status-blocked-border bg-status-blocked-bg px-1 py-0.5 font-mono-tabular text-[11px] font-semibold text-status-blocked"
          >
            {part}
          </mark>
        ) : isDlpRedactionToken(part) ? (
          <mark
            key={idx}
            className="mx-0.5 rounded border border-status-alert-border bg-status-alert-bg px-1 py-0.5 font-mono-tabular text-[11px] font-semibold text-status-alert"
          >
            {part}
          </mark>
        ) : (
          <React.Fragment key={idx}>{part}</React.Fragment>
        ),
      )}
    </>
  );
}

interface AuditLogsPageProps {
  capabilities?: OpsCapabilities | null;
  userRole?: UserRole | null;
  initialPlane?: AuditPlane;
  initialStatusClass?: '' | FinOpsStatusClass;
  onPlaneChange?: (plane: AuditPlane) => void;
}

export function AuditLogsPage({
  capabilities,
  userRole,
  initialPlane = 'finops',
  initialStatusClass = '',
  onPlaneChange,
}: AuditLogsPageProps) {
  const { pushToast } = useToast();
  const [plane, setPlane] = useState<AuditPlane>(initialPlane);

  const selectPlane = useCallback(
    (nextPlane: AuditPlane) => {
      setPlane(nextPlane);
      setPage(1);
      onPlaneChange?.(nextPlane);
    },
    [onPlaneChange],
  );
  const [finopsEvents, setFinopsEvents] = useState<FinOpsEvent[]>([]);
  const [finopsTotal, setFinopsTotal] = useState(0);
  const [toolEvents, setToolEvents] = useState<ToolUsageEvent[]>([]);
  const [toolTotal, setToolTotal] = useState(0);
  const [toolCategoryFilter, setToolCategoryFilter] = useState<'' | ToolCategory>('');
  const [toolStatusFilter, setToolStatusFilter] = useState<'' | ToolExecutionStatus>('');
  const [toolSourceFilter, setToolSourceFilter] = useState<'' | ToolTelemetrySource>('');
  const [socEvents, setSocEvents] = useState<SocAuditEvent[]>([]);
  const [socTotal, setSocTotal] = useState(0);
  const [socDetailsById, setSocDetailsById] = useState<Record<string, SocAuditEvent>>({});
  const [loadingSocDetailId, setLoadingSocDetailId] = useState<string | null>(null);
  const [adminEvents, setAdminEvents] = useState<AdminAuditEvent[]>([]);
  const [adminTotal, setAdminTotal] = useState(0);
  const [alerts, setAlerts] = useState<BudgetAlertEvent[]>([]);
  const [unackedCount, setUnackedCount] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [socForbidden, setSocForbidden] = useState(false);
  const [ackingAlertId, setAckingAlertId] = useState<string | null>(null);
  const [ackingAll, setAckingAll] = useState(false);

  // Filters
  const [search, setSearch] = useState('');
  const [timeWindow, setTimeWindow] = useState<AuditTimeWindow>('24h');
  const [tree, setTree] = useState<HierarchyTreeResponse | null>(null);
  const [scopeFilter, setScopeFilter] = useState<ScopeSelection | null>(null);
  const [actionFilter, setActionFilter] = useState<'' | BudgetDecision>('');
  const [statusClassFilter, setStatusClassFilter] = useState<'' | FinOpsStatusClass>(
    initialStatusClass,
  );
  const [verdictFilter, setVerdictFilter] = useState<'' | ModelArmorVerdict>('');
  const [alertAckFilter, setAlertAckFilter] = useState<AlertAckFilter>('all');
  const [expandedSocIds, setExpandedSocIds] = useState<Record<string, boolean>>({});
  const [expandedAdminIds, setExpandedAdminIds] = useState<Record<string, boolean>>({});
  const [triageBusyId, setTriageBusyId] = useState<string | null>(null);
  const [triagePopoverId, setTriagePopoverId] = useState<string | null>(null);
  const [triageDraftStatus, setTriageDraftStatus] = useState<SocTriageStatus>('open');
  const [triageDraftAssignee, setTriageDraftAssignee] = useState('');
  const [triageDraftTicketUrl, setTriageDraftTicketUrl] = useState('');
  const [triageDraftNote, setTriageDraftNote] = useState('');
  const [enforcingRetention, setEnforcingRetention] = useState(false);
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getHierarchy({ includeUsers: false })
      .then((h) => {
        if (active) setTree(h);
      })
      .catch(() => {
        // Non-fatal scope filter lookup
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    setPlane(initialPlane);
    setPage(1);
  }, [initialPlane]);

  useEffect(() => {
    setStatusClassFilter(initialStatusClass);
    setPage(1);
  }, [initialStatusClass]);

  const isBigQueryLive = capabilities?.telemetrySource === 'bigquery';
  const isLiveGateway = capabilities?.liveGatewayConnected === true;
  const socDisabledByConfig = capabilities?.socViewerEnabled === false;
  const consoleEnabled = isLiveGateway || capabilities?.enableGatewaySimulator !== false;
  const roleCaps = userRole ? getRoleCapabilities(userRole) : null;
  const roleDeniedSoc = Boolean(roleCaps) && !roleCaps!.canViewSocPromptAudit;
  const canTriageSoc = !roleCaps || roleCaps.canTriageSocAudit;
  const canViewAdminAudit = !roleCaps || roleCaps.canViewAdminAudit;
  const isOrgAdmin = !userRole || userRole === 'org_admin';
  const deployedRetentionDays = capabilities?.deployedPromptAuditRetentionDays ?? 90;

  const baseScopeTypes: ScopeType[] =
    userRole === 'team_manager' ? ['team', 'user'] : ['bu', 'team', 'user'];
  const pickerScopeTypes: ScopeType[] =
    plane === 'soc' || plane === 'admin'
      ? userRole === 'team_manager'
        ? []
        : ['bu']
      : baseScopeTypes;
  const activeScopeMatchesPlane =
    scopeFilter !== null && pickerScopeTypes.includes(scopeFilter.scopeType);
  const filterBuId = scopeFilter?.scopeType === 'bu' ? scopeFilter.scopeId : undefined;
  const filterTeamId = scopeFilter?.scopeType === 'team' ? scopeFilter.scopeId : undefined;
  const filterUserId = scopeFilter?.scopeType === 'user' ? scopeFilter.scopeId : undefined;

  // Fetch unacknowledged alert badge quietly on mount
  useEffect(() => {
    let active = true;
    getBudgetAlerts({ limit: 100, acknowledged: false })
      .then((res) => {
        if (active) setUnackedCount(res.alerts.length);
      })
      .catch(() => {
        // Non-fatal badge lookup
      });
    return () => {
      active = false;
    };
  }, []);

  const loadLogs = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      setSocForbidden(false);

      if (plane === 'soc') {
        if (socDisabledByConfig) {
          setSocEvents([]);
          setLoading(false);
          return;
        }
        if (roleDeniedSoc) {
          setSocEvents([]);
          setSocForbidden(true);
          setLoading(false);
          return;
        }
      }

      try {
        const fromIso = computeFromIso(timeWindow);
        if (plane === 'finops') {
          const res = await getFinOpsLogsPage({
            buId: filterBuId,
            teamId: filterTeamId,
            userId: filterUserId,
            from: fromIso,
            search: search.trim() || undefined,
            budgetAction: actionFilter || undefined,
            httpStatusClass: statusClassFilter || undefined,
            limit: pageSize,
            page,
          });
          setFinopsEvents(res.events);
          setFinopsTotal(res.total);
        } else if (plane === 'tools') {
          const res = await getToolLogsPage({
            buId: filterBuId,
            teamId: filterTeamId,
            userId: filterUserId,
            from: fromIso,
            search: search.trim() || undefined,
            toolCategory: toolCategoryFilter || undefined,
            status: toolStatusFilter || undefined,
            telemetrySource: toolSourceFilter || undefined,
            page,
            pageSize,
          });
          setToolEvents(res.items);
          setToolTotal(res.total);
        } else if (plane === 'soc') {
          const res = await getSocLogsPage({
            buId: filterBuId,
            from: fromIso,
            search: search.trim() || undefined,
            verdict: verdictFilter || undefined,
            limit: pageSize,
            page,
          });
          setSocEvents(res.events);
          setSocTotal(res.total);
        } else if (plane === 'admin') {
          const res = await getAdminAuditLogs({
            buId: filterBuId,
            from: fromIso,
            search: search.trim() || undefined,
            limit: pageSize,
            page,
          });
          setAdminEvents(res.events);
          setAdminTotal(res.total);
        } else {
          const res = await getBudgetAlerts({
            limit: 150,
            acknowledged:
              alertAckFilter === 'all'
                ? undefined
                : alertAckFilter === 'acked',
          });
          const fromMs = fromIso ? Date.parse(fromIso) : null;
          const q = search.trim().toLowerCase();
          const filteredAlerts = res.alerts.filter((a) => {
            if (fromMs !== null && Number.isFinite(fromMs)) {
              const ts = Date.parse(a.eventTs);
              if (Number.isFinite(ts) && ts < fromMs) return false;
            }
            if (!q) return true;
            return [a.scopeName, a.scopeId, a.requestedModel, a.userEmail ?? '', a.actionTaken]
              .join(' ')
              .toLowerCase()
              .includes(q);
          });
          setAlerts(filteredAlerts);
          if (alertAckFilter === 'all') {
            setUnackedCount(res.alerts.filter((a) => !a.acknowledged).length);
          } else if (alertAckFilter === 'unacked') {
            setUnackedCount(res.alerts.length);
          }
        }
      } catch (err) {
        if (plane === 'soc' && err instanceof ApiError && err.status === 403) {
          setSocForbidden(true);
          setSocEvents([]);
        } else {
          setError(err instanceof Error ? err.message : 'Failed to load observability records');
        }
      } finally {
        setLoading(false);
      }
    },
    [
      plane,
      search,
      timeWindow,
      filterBuId,
      filterTeamId,
      filterUserId,
      actionFilter,
      statusClassFilter,
      toolCategoryFilter,
      toolStatusFilter,
      toolSourceFilter,
      verdictFilter,
      alertAckFilter,
      page,
      pageSize,
      socDisabledByConfig,
      roleDeniedSoc,
    ],
  );

  async function handleToggleSocCard(item: SocAuditEvent) {
    const nextOpen = !expandedSocIds[item.auditId];
    setExpandedSocIds((prev) => ({ ...prev, [item.auditId]: nextOpen }));
    if (nextOpen && !socDetailsById[item.auditId]) {
      setLoadingSocDetailId(item.auditId);
      try {
        const full = await getSocLogDetail(item.auditId);
        setSocDetailsById((prev) => ({ ...prev, [item.auditId]: full }));
      } catch {
        // fallback to preview payload already returned on list
      } finally {
        setLoadingSocDetailId((curr) => (curr === item.auditId ? null : curr));
      }
    }
  }

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadLogs(false);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [loadLogs]);

  function handleExportFinOpsCsv() {
    if (finopsTotal === 0) return;
    const url = buildFinOpsExportCsvUrl({
      buId: filterBuId,
      teamId: filterTeamId,
      userId: filterUserId,
      from: computeFromIso(timeWindow),
      search: search.trim() || undefined,
      budgetAction: actionFilter || undefined,
      httpStatusClass: statusClassFilter || undefined,
    });
    const link = document.createElement('a');
    link.href = url;
    link.download = `agy-finops-ledger-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    pushToast({
      variant: 'success',
      title: `Exporting up to ${finopsTotal.toLocaleString()} FinOps rows`,
      description: 'Server-side Plane A CSV download started with active filters applied.',
    });
  }

  async function handleAckAlert(alert: BudgetAlertEvent) {
    setAckingAlertId(alert.alertId);
    try {
      await acknowledgeBudgetAlert(alert.alertId);
      setAlerts((prev) =>
        prev.map((a) => (a.alertId === alert.alertId ? { ...a, acknowledged: true } : a)),
      );
      setUnackedCount((c) => Math.max(0, c - 1));
      pushToast({
        variant: 'success',
        title: `Acknowledged ${alert.thresholdPct}% alert for ${alert.scopeName}`,
        description: 'Persisted across SQL ledger and live Gateway Redis alert store.',
      });
      if (alertAckFilter === 'unacked') {
        void loadLogs(true);
      }
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Acknowledge failed',
        description: err instanceof Error ? err.message : 'Unable to acknowledge alert',
      });
    } finally {
      setAckingAlertId(null);
    }
  }

  async function handleAckAllAlerts() {
    setAckingAll(true);
    try {
      const res = await acknowledgeAllBudgetAlerts();
      setAlerts((prev) => prev.map((a) => ({ ...a, acknowledged: true })));
      setUnackedCount(0);
      pushToast({
        variant: 'success',
        title: `Acknowledged ${res.acknowledgedCount} alert${res.acknowledgedCount === 1 ? '' : 's'}`,
      });
      if (alertAckFilter === 'unacked') {
        void loadLogs(true);
      }
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Bulk acknowledge failed',
        description: err instanceof Error ? err.message : 'Unable to acknowledge alerts',
      });
    } finally {
      setAckingAll(false);
    }
  }

  function applySocTriageUpdate(auditId: string, triage: SocCaseTriage) {
    setSocEvents((prev) =>
      prev.map((ev) => (ev.auditId === auditId ? { ...ev, triage } : ev)),
    );
    setSocDetailsById((prev) =>
      prev[auditId] ? { ...prev, [auditId]: { ...prev[auditId], triage } } : prev,
    );
  }

  async function handleQuickSocTriageChange(
    item: SocAuditEvent,
    nextStatus: SocTriageStatus,
  ) {
    if (!canTriageSoc) return;
    setTriageBusyId(item.auditId);
    try {
      const updated = await updateSocTriage(item.auditId, {
        triageStatus: nextStatus,
        assigneeEmail: item.triage?.assigneeEmail ?? null,
        resolutionNote: item.triage?.resolutionNote ?? null,
        ticketUrl: item.triage?.ticketUrl ?? null,
      });
      applySocTriageUpdate(item.auditId, updated);
      pushToast({
        variant: 'success',
        title: `Marked case ${socTriageBadgeSpec(nextStatus).label}`,
        description: `SOC audit record ${item.auditId.slice(0, 12)} updated.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Failed to update SOC triage status',
        description: err instanceof Error ? err.message : 'Unable to save case triage',
      });
    } finally {
      setTriageBusyId((curr) => (curr === item.auditId ? null : curr));
    }
  }

  function openSocTriagePopover(item: SocAuditEvent) {
    if (triagePopoverId === item.auditId) {
      setTriagePopoverId(null);
      return;
    }
    const current = item.triage;
    setTriagePopoverId(item.auditId);
    setTriageDraftStatus(current?.triageStatus ?? 'open');
    setTriageDraftAssignee(current?.assigneeEmail ?? '');
    setTriageDraftTicketUrl(current?.ticketUrl ?? '');
    setTriageDraftNote(current?.resolutionNote ?? '');
  }

  async function handleSaveSocTriagePopover(item: SocAuditEvent, e: React.FormEvent) {
    e.preventDefault();
    if (!canTriageSoc) return;
    setTriageBusyId(item.auditId);
    try {
      const updated = await updateSocTriage(item.auditId, {
        triageStatus: triageDraftStatus,
        assigneeEmail: triageDraftAssignee.trim() || null,
        ticketUrl: triageDraftTicketUrl.trim() || null,
        resolutionNote: triageDraftNote.trim() || null,
      });
      applySocTriageUpdate(item.auditId, updated);
      setTriagePopoverId(null);
      pushToast({
        variant: 'success',
        title: 'SOC case triage saved',
        description: `Status set to ${socTriageBadgeSpec(triageDraftStatus).label}.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Failed to save SOC case notes',
        description: err instanceof Error ? err.message : 'Unable to save triage metadata',
      });
    } finally {
      setTriageBusyId((curr) => (curr === item.auditId ? null : curr));
    }
  }

  function handleExportSocJson() {
    const url = exportSocAuditUrl({
      buId: filterBuId,
      verdict: verdictFilter || undefined,
      search: search.trim() || undefined,
      from: computeFromIso(timeWindow),
    });
    const link = document.createElement('a');
    link.href = url;
    link.download = `agy-soc-audit-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    pushToast({
      variant: 'success',
      title: 'Exporting SOC Prompt Audit JSON',
      description: 'Server-side Plane B redacted JSON export started with active filters.',
    });
  }

  async function handleEnforceSocRetention() {
    if (!isOrgAdmin) return;
    setEnforcingRetention(true);
    try {
      const res = await enforceSocRetention();
      const purged = res.deletedRows ?? res.deletedCount ?? res.purgedCount ?? 0;
      pushToast({
        variant: 'success',
        title: 'SOC retention sweep completed',
        description:
          res.message ??
          `Purged ${purged.toLocaleString('en-US')} expired SOC audit record${purged === 1 ? '' : 's'} older than ${res.retentionDays ?? deployedRetentionDays} days.`,
      });
      await loadLogs(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Retention enforcement failed',
        description: err instanceof Error ? err.message : 'Unable to run SOC retention sweep',
      });
    } finally {
      setEnforcingRetention(false);
    }
  }

  function handleExportAdminAudit(format: 'csv' | 'ndjson') {
    if (adminTotal === 0 && adminEvents.length === 0) return;
    const url = exportAdminAuditUrl(format, {
      buId: filterBuId,
      from: computeFromIso(timeWindow),
      search: search.trim() || undefined,
    });
    const link = document.createElement('a');
    link.href = url;
    link.download = `agy-admin-audit-${new Date().toISOString().slice(0, 10)}.${format}`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    pushToast({
      variant: 'success',
      title:
        format === 'ndjson'
          ? 'Exporting Admin Audit SIEM NDJSON'
          : 'Exporting Admin Audit CSV',
      description: 'Server-side Plane C export started with active filters applied.',
    });
  }

  function handleExportAlertsCsv() {
    const headers = [
      'event_ts',
      'alert_id',
      'scope',
      'scope_id',
      'scope_name',
      'threshold_pct',
      'utilization_pct',
      'action_taken',
      'acknowledged',
    ];
    const lines = [
      headers.join(','),
      ...alerts.map((a) =>
        [
          a.eventTs,
          a.alertId,
          a.scopeType,
          a.scopeId,
          a.scopeName,
          a.thresholdPct,
          a.actualPct.toFixed(1),
          a.actionTaken,
          a.acknowledged ? 'true' : 'false',
        ]
          .map(escapeCsvCell)
          .join(','),
      ),
    ];
    const blob = new Blob([`${lines.join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `agy-budget-alerts-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    pushToast({
      variant: 'success',
      title: `Exported ${alerts.length} budget alert records`,
    });
  }

  function getFinOpsSquareDotClass(ev: FinOpsEvent): string {
    if (ev.budgetAction === 'BLOCK' || ev.httpStatus >= 400) {
      return 'bg-red-500 dark:bg-red-400';
    }
    if (ev.budgetAction === 'DOWNGRADE' || ev.wasDowngraded) {
      return 'bg-orange-500 dark:bg-orange-400';
    }
    return 'bg-positive';
  }

  function getToolSquareDotClass(status: ToolExecutionStatus): string {
    if (status === 'ERROR' || status === 'DENIED') {
      return 'bg-red-500 dark:bg-red-400';
    }
    if (status === 'CANCELED') {
      return 'bg-amber-500 dark:bg-amber-400';
    }
    if (status === 'PROPOSED') {
      return 'bg-plot';
    }
    return 'bg-positive';
  }

  const finopsSummaryBreakdown = useMemo(() => {
    const total = finopsEvents.length;
    if (total === 0) return null;
    let allowCount = 0;
    let downgradeCount = 0;
    let blockedCount = 0;
    let totalUsd = 0;
    for (const ev of finopsEvents) {
      totalUsd += ev.estimatedUsd || 0;
      if (ev.budgetAction === 'BLOCK' || ev.httpStatus >= 400) {
        blockedCount += 1;
      } else if (ev.budgetAction === 'DOWNGRADE' || ev.wasDowngraded) {
        downgradeCount += 1;
      } else {
        allowCount += 1;
      }
    }
    const segments: ProportionalSegmentItem[] = [
      {
        id: 'allow',
        label: 'ALLOW',
        count: allowCount.toLocaleString('en-US'),
        pct: (allowCount / total) * 100,
        colorClass: 'bg-positive',
        signalLevel: 'healthy',
      },
      {
        id: 'downgrade',
        label: 'DOWNGRADE',
        count: downgradeCount.toLocaleString('en-US'),
        pct: (downgradeCount / total) * 100,
        colorClass: 'bg-orange-500 dark:bg-orange-400',
        signalLevel: downgradeCount > 0 ? 'medium' : 'info',
      },
      {
        id: 'blocked',
        label: 'BLOCKED',
        count: blockedCount.toLocaleString('en-US'),
        pct: (blockedCount / total) * 100,
        colorClass: 'bg-red-500 dark:bg-red-400',
        signalLevel: blockedCount > 0 ? 'high' : 'info',
      },
    ];
    return { total, totalUsd, segments };
  }, [finopsEvents]);

  return (
    <div className="space-y-4" data-testid="audit-logs-page">
      {/* Preline Underline Audit Plane Tabs (Single-Line Scrollable) + Filter Toolbar */}
      <div className="space-y-3">
        <div className="border-b border-line">
          <div
            role="tablist"
            aria-label="Observability split plane"
            className="-mb-px flex max-w-full items-center gap-5 overflow-x-auto whitespace-nowrap no-scrollbar text-[13px]"
          >
            <button
              type="button"
              id="audit-plane-finops"
              data-testid="audit-plane-finops"
              role="tab"
              aria-selected={plane === 'finops'}
              onClick={() => selectPlane('finops')}
              className={`shrink-0 border-b-2 pb-2.5 pt-1 font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
                plane === 'finops'
                  ? 'border-plot font-semibold text-plot'
                  : 'border-transparent text-mid hover:border-line-strong hover:text-ink'
              }`}
            >
              FinOps Ledger
            </button>
            <button
              type="button"
              id="audit-plane-tools"
              data-testid="audit-plane-tools"
              role="tab"
              aria-selected={plane === 'tools'}
              onClick={() => selectPlane('tools')}
              className={`inline-flex shrink-0 items-center gap-1.5 border-b-2 pb-2.5 pt-1 font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
                plane === 'tools'
                  ? 'border-plot font-semibold text-plot'
                  : 'border-transparent text-mid hover:border-line-strong hover:text-ink'
              }`}
            >
              <Wrench className="h-3.5 w-3.5 text-plot" aria-hidden="true" />
              Tools
            </button>
            <button
              type="button"
              id="audit-plane-soc"
              data-testid="audit-plane-soc"
              role="tab"
              aria-selected={plane === 'soc'}
              onClick={() => selectPlane('soc')}
              className={`inline-flex shrink-0 items-center gap-1.5 border-b-2 pb-2.5 pt-1 font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
                plane === 'soc'
                  ? 'border-plot font-semibold text-plot'
                  : 'border-transparent text-mid hover:border-line-strong hover:text-ink'
              }`}
            >
              <Lock className="h-3.5 w-3.5 text-status-alert" aria-hidden="true" />
              SOC Prompt Audit
            </button>
            <button
              type="button"
              id="audit-plane-alerts"
              data-testid="audit-plane-alerts"
              role="tab"
              aria-selected={plane === 'alerts'}
              onClick={() => selectPlane('alerts')}
              className={`inline-flex shrink-0 items-center gap-1.5 border-b-2 pb-2.5 pt-1 font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
                plane === 'alerts'
                  ? 'border-plot font-semibold text-plot'
                  : 'border-transparent text-mid hover:border-line-strong hover:text-ink'
              }`}
            >
              <Bell className="h-3.5 w-3.5 text-status-alert" aria-hidden="true" />
              Gateway Alerts
              {unackedCount > 0 ? (
                <span className="rounded-full border border-status-alert-border bg-status-alert-bg px-1.5 py-0.5 font-mono-tabular text-[10px] font-semibold leading-none text-status-alert">
                  {unackedCount}
                </span>
              ) : null}
            </button>
            {canViewAdminAudit ? (
              <button
                type="button"
                id="audit-plane-admin"
                data-testid="audit-plane-admin"
                role="tab"
                aria-selected={plane === 'admin'}
                onClick={() => selectPlane('admin')}
                className={`inline-flex shrink-0 items-center gap-1.5 border-b-2 pb-2.5 pt-1 font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
                  plane === 'admin'
                    ? 'border-plot font-semibold text-plot'
                    : 'border-transparent text-mid hover:border-line-strong hover:text-ink'
                }`}
              >
                <History className="h-3.5 w-3.5 text-plot" aria-hidden="true" />
                Admin Changes
              </button>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Compact Time-Range Pills (24h default) */}
          <div
            role="group"
            aria-label="Log time range"
            data-testid="audit-time-window"
            className="inline-flex h-9 items-center rounded-lg border border-line bg-well p-0.5"
          >
            {AUDIT_TIME_WINDOWS.map((w) => (
              <button
                key={w.id}
                type="button"
                id={`audit-window-${w.id}`}
                data-testid={`audit-window-${w.id}`}
                aria-pressed={timeWindow === w.id}
                onClick={() => {
                  setTimeWindow(w.id);
                  setPage(1);
                }}
                className={`rounded-md px-2.5 py-1 font-mono-tabular text-[11.5px] font-medium transition-colors ${
                  timeWindow === w.id
                    ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                    : 'text-mid hover:text-ink'
                }`}
              >
                {w.label}
              </button>
            ))}
          </div>

          {/* Async Scope Picker (BU / Team / Engineer) */}
          {tree && plane !== 'alerts' && pickerScopeTypes.length > 0 ? (
            <div className="flex items-center gap-1" data-testid="audit-scope-picker">
              <AsyncScopePicker
                tree={tree}
                allowedScopeTypes={pickerScopeTypes}
                value={
                  activeScopeMatchesPlane && scopeFilter
                    ? scopeFilter
                    : {
                        scopeType: pickerScopeTypes[0],
                        scopeId: '',
                        label: pickerScopeTypes.length === 1 ? 'All BUs' : 'All scopes',
                      }
                }
                onChange={(next) => {
                  setScopeFilter(next);
                  setPage(1);
                }}
              />
              {activeScopeMatchesPlane ? (
                <button
                  type="button"
                  id="audit-clear-scope-btn"
                  data-testid="audit-clear-scope-btn"
                  aria-label="Clear scope filter"
                  title="Clear scope filter"
                  onClick={() => {
                    setScopeFilter(null);
                    setPage(1);
                  }}
                  className="inline-flex h-9 w-8 items-center justify-center rounded-lg border border-line bg-card text-muted transition-colors hover:border-line-strong hover:text-ink"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="relative w-full sm:w-44 xl:w-48">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted"
              aria-hidden="true"
            />
            <input
              id="audit-search-input"
              data-testid="audit-search-input"
              aria-label={
                plane === 'finops'
                  ? 'Filter FinOps ledger by user, model, or request ID'
                  : plane === 'tools'
                    ? 'Filter tool events by tool name, MCP server, user, or trace'
                    : plane === 'soc'
                      ? 'Filter SOC prompt audit by user, finding, or prompt'
                      : plane === 'admin'
                        ? 'Filter admin changes by actor, action, or target'
                        : 'Filter gateway alerts by scope, user, or model'
              }
              type="text"
              placeholder={
                plane === 'finops'
                  ? 'Filter user, model, ID…'
                  : plane === 'tools'
                    ? 'Filter tool, MCP, user…'
                    : plane === 'soc'
                      ? 'Filter user, finding…'
                      : plane === 'admin'
                        ? 'Filter actor, action…'
                        : 'Filter scope, user, model…'
              }
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              className="preline-search-soft h-9 pl-8.5 text-xs"
            />
          </div>

          {plane === 'finops' ? (
            <>
              <select
                id="audit-action-filter"
                aria-label="Filter by budget action"
                value={actionFilter}
                onChange={(e) => {
                  setActionFilter(e.target.value as '' | BudgetDecision);
                  setPage(1);
                }}
                className="ledger-input h-9 w-32 py-1 text-xs"
              >
                <option value="">All Decisions</option>
                <option value="ALLOW">ALLOW</option>
                <option value="DOWNGRADE">DOWNGRADE</option>
                <option value="BLOCK">BLOCK 429</option>
              </select>
              <select
                id="audit-status-class-filter"
                data-testid="audit-status-class-filter"
                aria-label="Filter by HTTP status class"
                value={statusClassFilter}
                onChange={(e) => {
                  setStatusClassFilter(e.target.value as '' | FinOpsStatusClass);
                  setPage(1);
                }}
                className="ledger-input h-9 w-36 py-1 text-xs"
              >
                <option value="">All HTTP Status</option>
                <option value="2xx">2xx OK</option>
                <option value="errors">Errors (4xx/5xx)</option>
                <option value="429">429 Budget Stop</option>
                <option value="400">400 Model Armor</option>
                <option value="403">403 Policy Denied</option>
                <option value="5xx">5xx Upstream</option>
              </select>
            </>
          ) : plane === 'tools' ? (
            <>
              <select
                aria-label="Filter tool category"
                value={toolCategoryFilter}
                onChange={(e) => {
                  setToolCategoryFilter(e.target.value as '' | ToolCategory);
                  setPage(1);
                }}
                className="ledger-input h-9 w-36 py-1 text-xs"
              >
                <option value="">All Categories</option>
                <option value="filesystem">Filesystem</option>
                <option value="terminal">Terminal</option>
                <option value="code_search">Code Search</option>
                <option value="mcp">MCP</option>
                <option value="web_browser">Web &amp; Browser</option>
                <option value="subagent">Subagent</option>
                <option value="planning">Planning</option>
                <option value="hook">Hooks</option>
              </select>
              <select
                aria-label="Filter tool status"
                value={toolStatusFilter}
                onChange={(e) => {
                  setToolStatusFilter(e.target.value as '' | ToolExecutionStatus);
                  setPage(1);
                }}
                className="ledger-input h-9 w-32 py-1 text-xs"
              >
                <option value="">All Statuses</option>
                <option value="DONE">DONE</option>
                <option value="PROPOSED">PROPOSED</option>
                <option value="ERROR">ERROR</option>
                <option value="DENIED">DENIED</option>
                <option value="CANCELED">CANCELED</option>
              </select>
              <select
                aria-label="Filter tool telemetry source"
                value={toolSourceFilter}
                onChange={(e) => {
                  setToolSourceFilter(e.target.value as '' | ToolTelemetrySource);
                  setPage(1);
                }}
                className="ledger-input h-9 w-36 py-1 text-xs"
              >
                <option value="">All Layers</option>
                <option value="gateway_wire">Layer 1: Wire</option>
                <option value="client_otlp">Layer 2: OTLP</option>
              </select>
            </>
          ) : plane === 'soc' ? (
            <select
              id="audit-verdict-filter"
              aria-label="Filter by Model Armor verdict"
              value={verdictFilter}
              onChange={(e) => {
                setVerdictFilter(e.target.value as '' | ModelArmorVerdict);
                setPage(1);
              }}
              className="ledger-input h-9 w-40 py-1 text-xs"
            >
              <option value="">All Verdicts</option>
              <option value="MASKED">SDP MASKED</option>
              <option value="BLOCKED">BLOCKED</option>
              <option value="PASS">PASS</option>
            </select>
          ) : plane === 'alerts' ? (
            <select
              id="audit-alerts-filter"
              aria-label="Filter by alert status"
              value={alertAckFilter}
              onChange={(e) => setAlertAckFilter(e.target.value as AlertAckFilter)}
              className="ledger-input h-9 w-44 py-1 text-xs"
            >
              <option value="all">All Alerts</option>
              <option value="unacked">Unacknowledged Only</option>
              <option value="acked">Acknowledged</option>
            </select>
          ) : null}

          {plane === 'finops' ? (
            <button
              type="button"
              id="audit-export-csv-btn"
              data-testid="audit-export-csv-btn"
              disabled={finopsEvents.length === 0}
              onClick={handleExportFinOpsCsv}
              className="ledger-btn-secondary h-9 px-3 py-1"
            >
              <Download className="h-3.5 w-3.5" />
              Export CSV
            </button>
          ) : plane === 'soc' && !socDisabledByConfig && !roleDeniedSoc ? (
            <button
              type="button"
              id="audit-export-soc-json-btn"
              data-testid="audit-export-soc-json-btn"
              disabled={socEvents.length === 0}
              onClick={handleExportSocJson}
              className="ledger-btn-secondary h-9 px-3 py-1"
            >
              <Download className="h-3.5 w-3.5" />
              Export JSON
            </button>
          ) : plane === 'admin' ? (
            <>
              <button
                type="button"
                id="audit-export-admin-csv-btn"
                data-testid="audit-export-admin-csv-btn"
                disabled={adminEvents.length === 0}
                onClick={() => handleExportAdminAudit('csv')}
                className="ledger-btn-secondary h-9 py-1"
              >
                <Download className="h-3.5 w-3.5" />
                Export CSV
              </button>
              <button
                type="button"
                id="audit-export-admin-ndjson-btn"
                data-testid="audit-export-admin-ndjson-btn"
                disabled={adminEvents.length === 0}
                onClick={() => handleExportAdminAudit('ndjson')}
                className="ledger-btn-secondary h-9 py-1"
              >
                <Download className="h-3.5 w-3.5" />
                SIEM NDJSON
              </button>
            </>
          ) : plane === 'alerts' ? (
            <>
              {unackedCount > 0 ? (
                <button
                  type="button"
                  id="audit-ack-all-alerts-btn"
                  data-testid="audit-ack-all-alerts-btn"
                  disabled={ackingAll}
                  onClick={() => void handleAckAllAlerts()}
                  className="ledger-btn-secondary h-9 py-1"
                >
                  <Check className="h-3.5 w-3.5" />
                  {ackingAll ? 'Acknowledging…' : `Acknowledge all (${unackedCount})`}
                </button>
              ) : null}
              <button
                type="button"
                id="audit-export-alerts-csv-btn"
                disabled={alerts.length === 0}
                onClick={handleExportAlertsCsv}
                className="ledger-btn-secondary h-9 py-1"
              >
                <Download className="h-3.5 w-3.5" />
                Export CSV
              </button>
            </>
          ) : null}

          <button
            type="button"
            id="audit-refresh-btn"
            onClick={() => void loadLogs(false)}
            className="ledger-btn-secondary h-9 px-3 py-1"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
        </div>
      </div>

      {/* Separation-of-Duties Context Strip */}
      {plane === 'finops' ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-card px-4 py-2.5 text-xs text-mid shadow-2xs sm:flex-nowrap">
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <ShieldCheck className="h-4 w-4 shrink-0 text-plot" aria-hidden="true" />
              <span>
                <strong className="font-semibold text-ink">Plane A (BigQuery ag_finops):</strong>{' '}
                Metadata-only FinOps ledger (zero prompt bodies). Click any row to open its OTel
                waterfall and Google Cloud Trace link.
              </span>
            </div>
            <div
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap"
              data-testid="audit-telemetry-source-badge"
            >
              <Database className="h-3.5 w-3.5 text-plot" aria-hidden="true" />
              <StatusTag
                label={isBigQueryLive ? 'Live BigQuery' : 'SQL Ledger'}
                tone={isBigQueryLive ? 'healthy' : 'neutral'}
                mono
              />
            </div>
          </div>

          {/* Preline Analytics Incidents: Compact Proportional Decision Breakdown Card */}
          {!loading && !error && finopsSummaryBreakdown ? (
            <section
              data-testid="finops-decision-summary"
              className="preline-card px-5 py-4"
            >
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">
                    Decision Breakdown (Loaded Page)
                  </h2>
                  <span className="rounded-full border border-line bg-well px-2 py-0.5 font-mono-tabular text-[11px] font-medium text-ink">
                    {finopsSummaryBreakdown.total.toLocaleString('en-US')} of{' '}
                    {finopsTotal.toLocaleString('en-US')} events
                  </span>
                </div>
                <span className="font-mono-tabular text-xs font-medium text-mid">
                  Page Spend:{' '}
                  <strong className="text-ink">
                    {formatCurrency(finopsSummaryBreakdown.totalUsd, 4)}
                  </strong>
                </span>
              </div>
              <ProportionalSegmentBar segments={finopsSummaryBreakdown.segments} />
            </section>
          ) : null}
        </div>
      ) : plane === 'tools' ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-card px-4 py-2.5 text-xs text-mid shadow-2xs sm:flex-nowrap">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <Wrench className="h-4 w-4 shrink-0 text-plot" aria-hidden="true" />
            <span>
              <strong className="font-semibold text-ink">
                Plane A (BigQuery ag_finops.tool_usage_events):
              </strong>{' '}
              Dual-layer tool metadata stream combining always-on Gateway Wire calls and Antigravity
              Client OTLP execution events (zero prompts, paths, commands, or stdout).
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            <Database className="h-3.5 w-3.5 text-plot" aria-hidden="true" />
            <StatusTag
              label={isBigQueryLive ? 'Live BigQuery' : 'SQL Ledger'}
              tone={isBigQueryLive ? 'healthy' : 'neutral'}
              mono
            />
          </div>
        </div>
      ) : plane === 'soc' ? (
        <div
          data-testid="soc-separation-notice"
          className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-status-alert-border bg-status-alert-bg/50 px-4 py-3 text-xs text-ink sm:flex-nowrap sm:items-center"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Lock className="mt-0.5 h-4 w-4 shrink-0 text-status-alert" aria-hidden="true" />
            <div>
              <p className="font-semibold text-status-alert">
                Plane B (BigQuery ag_audit_prompts) — InfoSec Separation-of-Duties Restricted View
              </p>
              <p className="mt-0.5 text-mid">
                Encrypted at rest with Cloud KMS CMEK (deployed table retention:{' '}
                <strong
                  data-testid="soc-retention-days"
                  className="font-mono-tabular font-semibold text-ink"
                >
                  {deployedRetentionDays} days
                </strong>{' '}
                via Terraform partition TTL). Inline Google Cloud Model Armor SDP redacts detected
                secrets and PII tokens prior to write. Every read is logged to Cloud Audit Logs.
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
            {isOrgAdmin ? (
              <button
                type="button"
                id="btn-enforce-soc-retention"
                data-testid="btn-enforce-soc-retention"
                disabled={enforcingRetention}
                onClick={() => void handleEnforceSocRetention()}
                className="ledger-btn-secondary h-7 px-2.5 text-[11px]"
              >
                {enforcingRetention ? 'Purging…' : 'Enforce Retention'}
              </button>
            ) : null}
            {isBigQueryLive ? <StatusTag label="Live BigQuery" tone="healthy" mono /> : null}
          </div>
        </div>
      ) : plane === 'admin' ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-card px-4 py-2.5 text-xs text-mid shadow-2xs sm:flex-nowrap">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <History className="h-4 w-4 shrink-0 text-plot" aria-hidden="true" />
            <span>
              <strong className="font-semibold text-ink">Immutable Admin Change Trail:</strong>{' '}
              Records every budget cap update, bulk policy change, top-up approval, model catalog
              edit, IdP configuration change, and user revocation with server-verified actor email.
            </span>
          </div>
          <div className="shrink-0 whitespace-nowrap">
            <StatusTag label="CONTROL PLANE AUDIT" tone="cobalt" mono />
          </div>
        </div>
      ) : (
        <div
          data-testid="alerts-source-notice"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-card px-4 py-2.5 text-xs text-mid shadow-2xs sm:flex-nowrap"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <Bell className="h-4 w-4 shrink-0 text-status-alert" aria-hidden="true" />
            <span>
              <strong className="font-semibold text-ink">Live Gateway Threshold Alerts:</strong>{' '}
              Merges real-time Redis alerts (
              <code className="font-mono-tabular text-ink">agy:alerts:recent</code>) and SQL
              audit records across 70%, 85%, 90% downgrade, and 100% hard-stop events.
            </span>
          </div>
          <div className="shrink-0 whitespace-nowrap">
            <StatusTag label="LIVE REDIS + SQL" tone="healthy" mono />
          </div>
        </div>
      )}

      {/* Main Ledger View */}
      {error ? (
        <ErrorBanner message={error} onRetry={() => void loadLogs(false)} />
      ) : loading ? (
        <LoadingLedger rows={7} />
      ) : plane === 'finops' ? (
        <section className="preline-card overflow-hidden" data-testid="finops-events-table">
          {finopsEvents.length === 0 ? (
            <PrelineEmptyState
              title="No FinOps metadata events match"
              description={
                consoleEnabled
                  ? `Clear search filters or send a request in the ${isLiveGateway ? 'Live LLM Console' : 'Live Simulator'}.`
                  : 'Clear search filters or send your first gateway request via Antigravity CLI.'
              }
            />
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[780px] border-collapse text-left text-xs">
                  <thead>
                    <tr>
                      <th className="ledger-th px-2">Timestamp</th>
                      <th className="ledger-th px-2">User</th>
                      <th className="ledger-th px-2">BU / Team</th>
                      <th className="ledger-th px-2">Requested → Served</th>
                      <th className="ledger-th px-2">Action</th>
                      <th className="ledger-th px-2 text-right">Tokens / Cached</th>
                      <th className="ledger-th px-2 text-right">Cost / Latency</th>
                      <th className="ledger-th px-2 text-right">Trace</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {finopsEvents.map((ev) => {
                      const userMetaTitle = [
                        ev.clientSurface,
                        ev.authMethod,
                        `HTTP ${ev.httpStatus}`,
                        ev.errorCode,
                      ]
                        .filter(Boolean)
                        .join(' · ');
                      const modelTitle = ev.wasDowngraded
                        ? `${ev.requestedModel} → ${ev.servedModel}`
                        : ev.servedModel;

                      return (
                        <tr
                          key={ev.eventId}
                          data-testid={`finops-row-${ev.eventId}`}
                          onClick={() => setSelectedTraceId(ev.traceId || ev.requestId)}
                          className="cursor-pointer transition-colors hover:bg-surface-hover"
                        >
                          <td className="px-2 py-2.5 font-mono-tabular text-[11px] text-muted whitespace-nowrap">
                            {formatDateTime(ev.eventTs)}
                          </td>
                          <td className="max-w-[195px] px-2 py-2.5">
                            <p
                              title={ev.userEmail}
                              className="truncate font-mono-tabular text-[11.5px] font-medium text-ink"
                            >
                              {ev.userEmail}
                            </p>
                            <div
                              title={userMetaTitle}
                              className="mt-0.5 flex flex-wrap items-center gap-x-1 gap-y-1 font-mono-tabular text-[10.5px] text-muted"
                            >
                              <span className="max-w-[130px] truncate">
                                {ev.clientSurface}
                                {ev.authMethod ? ` · ${ev.authMethod}` : ''}
                              </span>
                              <span
                                className={`shrink-0 ${ev.httpStatus >= 400 ? 'font-semibold text-status-blocked' : ''}`}
                              >
                                · {ev.httpStatus}
                              </span>
                              {ev.errorCode ? (
                                <span
                                  title={ev.errorCode}
                                  className="inline-flex shrink-0 items-center whitespace-nowrap rounded bg-status-blocked-bg px-1.5 py-0.5 font-sans text-[10px] font-medium leading-none text-status-blocked"
                                >
                                  {formatFinOpsErrorBadge(ev.errorCode)}
                                </span>
                              ) : null}
                            </div>
                          </td>
                          <td
                            className="max-w-[110px] px-2 py-2.5 font-mono-tabular text-[11px]"
                            title={`${ev.buId} / ${ev.teamId}`}
                          >
                            <p className="truncate text-ink">{ev.buId}</p>
                            <p className="truncate text-[10.5px] text-muted">{ev.teamId}</p>
                          </td>
                          <td
                            className="max-w-[148px] px-2 py-2.5 font-mono-tabular text-[11.5px]"
                            title={modelTitle}
                          >
                            {ev.wasDowngraded ? (
                              <div className="flex flex-col leading-tight">
                                <span className="truncate text-[10.5px] text-muted line-through">
                                  {ev.requestedModel}
                                </span>
                                <span className="mt-0.5 flex min-w-0 items-center gap-1">
                                  <span className="shrink-0 text-status-downgraded">→</span>
                                  <strong className="truncate text-ink">
                                    {ev.servedModel}
                                  </strong>
                                </span>
                              </div>
                            ) : (
                              <span className="block truncate text-ink">
                                {ev.servedModel}
                              </span>
                            )}
                            {ev.toolCallCount && ev.toolCallCount > 0 ? (
                              <div className="mt-0.5 flex items-center gap-1 overflow-hidden">
                                <span
                                  title={ev.toolNames?.join(', ')}
                                  className="truncate rounded bg-blue-1/70 px-1.5 py-0 font-mono-tabular text-[10px] font-medium text-blue-5"
                                >
                                  {ev.toolCallCount} tool{ev.toolCallCount > 1 ? 's' : ''}
                                  {ev.toolNames && ev.toolNames.length > 0
                                    ? `: ${ev.toolNames.slice(0, 2).join(', ')}${ev.toolNames.length > 2 ? '…' : ''}`
                                    : ''}
                                </span>
                              </div>
                            ) : null}
                          </td>
                          <td className="px-2 py-2.5 whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              <span
                                aria-hidden="true"
                                className={`h-2 w-2 shrink-0 rounded-[2px] ${getFinOpsSquareDotClass(ev)}`}
                              />
                              <BudgetDecisionTag
                                decision={ev.budgetAction}
                                httpStatus={ev.httpStatus}
                                errorCode={ev.errorCode}
                              />
                            </div>
                          </td>
                          <td className="px-2 py-2.5 text-right font-mono-tabular text-[11px] whitespace-nowrap">
                            <div className="text-ink">
                              {formatTokens(ev.inputTokens + ev.outputTokens + ev.thinkingTokens)}
                            </div>
                            <div className="flex items-center justify-end gap-1.5 text-[10px]">
                              {ev.cachedInputTokens > 0 ? (
                                <span className="text-positive">
                                  {formatTokens(ev.cachedInputTokens)} cache
                                </span>
                              ) : null}
                              {ev.thinkingTokens > 0 ? (
                                <span className="text-muted">
                                  {formatTokens(ev.thinkingTokens)} think
                                </span>
                              ) : null}
                            </div>
                          </td>
                          <td className="px-2 py-2.5 text-right font-mono-tabular whitespace-nowrap">
                            <div className="font-semibold text-ink">
                              {formatCurrency(ev.estimatedUsd, 4)}
                            </div>
                            <div className="text-[10.5px] text-muted">
                              {formatLatency(ev.latencyMs)}
                            </div>
                          </td>
                          <td className="px-2 py-2.5 text-right whitespace-nowrap">
                            <button
                              type="button"
                              id={`view-trace-${ev.eventId}`}
                              data-testid={`view-trace-${ev.eventId}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedTraceId(ev.traceId || ev.requestId);
                              }}
                              className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-card px-2 font-mono-tabular text-[11px] font-medium text-plot whitespace-nowrap transition-colors hover:border-plot hover:bg-accent-subtle"
                            >
                              <Activity className="h-3 w-3 shrink-0" aria-hidden="true" />
                              Trace
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {finopsTotal > pageSize || page > 1 ? (
                <PaginationBar
                  page={page}
                  pageSize={pageSize}
                  total={finopsTotal}
                  totalPages={Math.max(1, Math.ceil(finopsTotal / pageSize))}
                  itemLabel="events"
                  onPageChange={setPage}
                  onPageSizeChange={(sz) => {
                    setPageSize(sz);
                    setPage(1);
                  }}
                />
              ) : null}
            </>
          )}
        </section>
      ) : plane === 'tools' ? (
        <section className="preline-card overflow-hidden" data-testid="tools-events-table">
          {toolEvents.length === 0 ? (
            <PrelineEmptyState
              title="No tool usage events match"
              description="Run an Antigravity agentic prompt that invokes tools (or enable Client OTLP via ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT) to stream real tool execution records here."
            />
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[780px] border-collapse text-left text-xs">
                  <thead>
                    <tr>
                      <th className="ledger-th px-2">Timestamp</th>
                      <th className="ledger-th px-2">User / Surface</th>
                      <th className="ledger-th px-2">Tool &amp; Category</th>
                      <th className="ledger-th px-2">Layer</th>
                      <th className="ledger-th px-2">Status</th>
                      <th className="ledger-th px-2 text-right">Duration</th>
                      <th className="ledger-th px-2 text-right" title="Payload / Schema size">
                        Payload
                      </th>
                      <th className="ledger-th px-2 text-right">Trace</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {toolEvents.map((ev) => {
                      const surfaceLine = `${ev.teamId} · ${ev.clientSurface}${ev.clientVersion ? ` v${ev.clientVersion}` : ''}`;
                      return (
                        <tr
                          key={ev.eventId}
                          onClick={() => {
                            if (ev.traceId) setSelectedTraceId(ev.traceId);
                          }}
                          className={
                            ev.traceId
                              ? 'cursor-pointer transition-colors hover:bg-surface-hover'
                              : 'hover:bg-surface-hover/50'
                          }
                        >
                          <td className="px-2 py-2.5 font-mono-tabular text-[11px] text-muted whitespace-nowrap">
                            {formatDateTime(ev.eventTs)}
                          </td>
                          <td className="max-w-[160px] px-2 py-2.5">
                            <p
                              title={ev.userEmail}
                              className="truncate font-mono-tabular text-[11.5px] font-medium text-ink"
                            >
                              {ev.userEmail}
                            </p>
                            <p
                              title={surfaceLine}
                              className="truncate font-mono-tabular text-[10.5px] text-muted"
                            >
                              {surfaceLine}
                            </p>
                          </td>
                          <td className="max-w-[195px] px-2 py-2.5">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span
                                title={ev.toolName}
                                className="truncate font-mono-tabular text-[11.5px] font-semibold text-ink"
                              >
                                {ev.toolName}
                              </span>
                              <span className="shrink-0 rounded bg-well px-1.5 py-0 font-mono-tabular text-[10px] text-mid">
                                {ev.toolCategory}
                              </span>
                            </div>
                            {ev.mcpServer || ev.servedModel ? (
                              <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
                                {ev.mcpServer ? (
                                  <span
                                    title={`mcp:${ev.mcpServer}`}
                                    className="shrink-0 rounded bg-blue-1/70 px-1.5 py-0 font-mono-tabular text-[10px] font-semibold text-blue-5"
                                  >
                                    mcp:{ev.mcpServer}
                                  </span>
                                ) : null}
                                {ev.servedModel ? (
                                  <span
                                    title={`model: ${ev.servedModel}`}
                                    className="truncate font-mono-tabular text-[10.5px] text-muted"
                                  >
                                    {ev.servedModel}
                                  </span>
                                ) : null}
                              </div>
                            ) : null}
                          </td>
                          <td className="px-2 py-2.5 whitespace-nowrap">
                            <span
                              title={
                                ev.telemetrySource === 'client_otlp'
                                  ? 'Layer 2: Client OTLP'
                                  : 'Layer 1: Gateway Wire'
                              }
                            >
                              <StatusTag
                                label={ev.telemetrySource === 'client_otlp' ? 'OTLP' : 'WIRE'}
                                tone={ev.telemetrySource === 'client_otlp' ? 'cobalt' : 'neutral'}
                                mono
                              />
                            </span>
                          </td>
                          <td className="px-2 py-2.5 whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              <span
                                aria-hidden="true"
                                className={`h-2 w-2 shrink-0 rounded-[2px] ${getToolSquareDotClass(ev.status)}`}
                              />
                              <StatusTag
                                label={ev.status}
                                tone={
                                  ev.status === 'ERROR' || ev.status === 'DENIED'
                                    ? 'blocked'
                                    : ev.status === 'CANCELED'
                                      ? 'alert'
                                      : ev.status === 'PROPOSED'
                                        ? 'neutral'
                                        : 'healthy'
                                }
                                mono
                              />
                            </div>
                          </td>
                          <td className="px-2 py-2.5 text-right font-mono-tabular text-mid whitespace-nowrap">
                            {ev.durationMs !== null ? formatLatency(ev.durationMs) : '—'}
                          </td>
                          <td className="px-2 py-2.5 text-right font-mono-tabular text-[11px] text-mid whitespace-nowrap">
                            {ev.resultEstTokens
                              ? `${formatTokens(ev.resultEstTokens)} res`
                              : ev.toolSchemaEstTokens
                                ? `${formatTokens(ev.toolSchemaEstTokens)} sch`
                                : ev.argBytes
                                  ? `${ev.argBytes} B`
                                  : '—'}
                          </td>
                          <td className="px-2 py-2.5 text-right whitespace-nowrap">
                            {ev.traceId ? (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSelectedTraceId(ev.traceId);
                                }}
                                className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-card px-2 font-mono-tabular text-[11px] font-medium text-plot whitespace-nowrap transition-colors hover:border-plot hover:bg-accent-subtle"
                              >
                                <Activity className="h-3 w-3 shrink-0" aria-hidden="true" />
                                Trace
                              </button>
                            ) : (
                              <span className="text-[11px] text-muted">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="border-t border-line">
                <PaginationBar
                  page={page}
                  pageSize={pageSize}
                  total={toolTotal}
                  totalPages={Math.max(1, Math.ceil(toolTotal / pageSize))}
                  onPageChange={setPage}
                  onPageSizeChange={(next) => {
                    setPageSize(next);
                    setPage(1);
                  }}
                  itemLabel="tool events"
                />
              </div>
            </>
          )}
        </section>
      ) : plane === 'soc' ? (
        /* Plane B: SOC Redacted Prompt Inspection Cards */
        <section className="space-y-3" data-testid="soc-audit-list">
          {socDisabledByConfig ? (
            <div
              data-testid="soc-viewer-disabled"
              className="preline-card flex items-start gap-3.5 p-6"
            >
              <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-line bg-well text-mid">
                <ShieldOff className="h-4 w-4" aria-hidden="true" />
              </span>
              <div>
                <h3 className="text-sm font-semibold text-ink">
                  SOC Prompt Audit Viewer Disabled
                </h3>
                <p className="mt-1 max-w-xl text-xs leading-relaxed text-mid">
                  Plane B BigQuery SOC prompt viewing is disabled in this environment (
                  <code className="font-mono-tabular">socViewerEnabled=false</code>). Only Plane A
                  metadata-only FinOps telemetry is queried by the Control Plane.
                </p>
              </div>
            </div>
          ) : socForbidden ? (
            <div
              data-testid="soc-viewer-forbidden"
              className="preline-card flex items-start gap-3.5 border-status-alert-border bg-status-alert-bg/40 p-6"
            >
              <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-status-alert-border bg-card text-status-alert">
                <Lock className="h-4 w-4" aria-hidden="true" />
              </span>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-ink">
                    Restricted InfoSec Access (HTTP 403)
                  </h3>
                  <StatusTag label="INFOSEC / ADMIN ONLY" tone="alert" mono />
                </div>
                <p className="mt-1 max-w-xl text-xs leading-relaxed text-mid">
                  Separation-of-duties policy restricts Plane B redacted prompt audit records to{' '}
                  <code className="font-mono-tabular">org_admin</code>,{' '}
                  <code className="font-mono-tabular">bu_admin</code>, and{' '}
                  <code className="font-mono-tabular">security_auditor</code> accounts. Switch back
                  to the Plane A FinOps Ledger to inspect spend, model mix, and token metrics.
                </p>
              </div>
            </div>
          ) : socEvents.length === 0 ? (
            <div className="preline-card">
              <PrelineEmptyState
                title="No SOC audit records match"
                description={
                  consoleEnabled
                    ? `Run the Model Armor SDP masking preset in the ${isLiveGateway ? 'Live LLM Console' : 'Live Simulator'} to generate a redacted audit entry.`
                    : 'Model Armor SDP audit entries appear here automatically once live traffic passes through the gateway.'
                }
              />
            </div>
          ) : (
            <>
              {socEvents.map((item) => {
                const isOpen = !!expandedSocIds[item.auditId];
                const fullItem = socDetailsById[item.auditId] ?? item;
                const isLoadingBody = loadingSocDetailId === item.auditId;
                const currentTriage = fullItem.triage ?? item.triage ?? null;
                const triageStatus: SocTriageStatus = currentTriage?.triageStatus ?? 'open';
                const triageBadge = socTriageBadgeSpec(triageStatus);
                const isTriagePopoverOpen = triagePopoverId === item.auditId;
                const isUpdatingTriage = triageBusyId === item.auditId;
                const dotColor =
                  item.modelArmorVerdict === 'BLOCKED'
                    ? 'bg-red-500 dark:bg-red-400'
                    : item.modelArmorVerdict === 'MASKED'
                      ? 'bg-amber-500 dark:bg-amber-400'
                      : 'bg-positive';

                return (
                  <article
                    key={item.auditId}
                    data-testid={`soc-card-${item.auditId}`}
                    className="preline-card overflow-visible"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-surface-hover">
                      <button
                        type="button"
                        onClick={() => void handleToggleSocCard(item)}
                        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                      >
                        {isOpen ? (
                          <ChevronDown className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
                        )}
                        <span
                          aria-hidden="true"
                          className={`h-2 w-2 shrink-0 rounded-[2px] ${dotColor}`}
                        />
                        <ModelArmorVerdictTag verdict={item.modelArmorVerdict} />
                        <StatusTag
                          label={triageBadge.label}
                          tone={triageBadge.tone}
                          className="shrink-0"
                        />
                        <span className="truncate font-mono-tabular text-xs font-semibold text-ink">
                          {item.userEmail}
                        </span>
                        <span className="hidden font-mono-tabular text-[11px] text-muted sm:inline">
                          {item.servedModel}
                        </span>
                        <div className="flex flex-wrap gap-1">
                          {item.detectedFindings.map((finding) => (
                            <StatusTag key={finding} label={finding} tone="alert" mono />
                          ))}
                        </div>
                      </button>

                      <div className="relative flex flex-wrap items-center gap-2">
                        {currentTriage?.ticketUrl ? (
                          <a
                            href={currentTriage.ticketUrl}
                            target="_blank"
                            rel="noreferrer"
                            title={currentTriage.ticketUrl}
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-paper px-2 text-[11px] font-medium text-plot hover:border-plot"
                          >
                            <ExternalLink className="h-3 w-3" aria-hidden="true" />
                            Ticket
                          </a>
                        ) : null}

                        {canTriageSoc ? (
                          <>
                            <select
                              aria-label={`Triage status for ${item.auditId}`}
                              data-testid={`soc-triage-select-${item.auditId}`}
                              disabled={isUpdatingTriage}
                              value={triageStatus}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) =>
                                void handleQuickSocTriageChange(
                                  item,
                                  e.target.value as SocTriageStatus,
                                )
                              }
                              className="h-7 rounded-lg border border-line bg-card px-2 text-[11px] font-medium text-ink focus:border-plot focus:outline-none disabled:opacity-50"
                            >
                              {SOC_TRIAGE_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>

                            <button
                              type="button"
                              data-testid={`soc-triage-notes-btn-${item.auditId}`}
                              aria-expanded={isTriagePopoverOpen}
                              title="Edit triage notes, assignee, and incident ticket URL"
                              onClick={(e) => {
                                e.stopPropagation();
                                openSocTriagePopover(fullItem);
                              }}
                              className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-colors ${
                                isTriagePopoverOpen || currentTriage?.resolutionNote || currentTriage?.ticketUrl
                                  ? 'border-blue-2 bg-blue-1 text-blue-5'
                                  : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink'
                              }`}
                            >
                              <MessageSquare className="h-3 w-3" aria-hidden="true" />
                              Notes
                            </button>
                          </>
                        ) : null}

                        <span className="font-mono-tabular text-[11px] text-muted">
                          {formatDateTime(item.eventTs)}
                        </span>
                        <button
                          type="button"
                          onClick={() => setSelectedTraceId(item.traceId)}
                          className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-card px-2.5 font-mono-tabular text-[11px] font-medium text-plot transition-colors hover:border-plot hover:bg-accent-subtle"
                        >
                          <Activity className="h-3 w-3" aria-hidden="true" />
                          Trace
                        </button>

                        {isTriagePopoverOpen && canTriageSoc ? (
                          <form
                            data-testid={`soc-triage-popover-${item.auditId}`}
                            onClick={(e) => e.stopPropagation()}
                            onSubmit={(e) => void handleSaveSocTriagePopover(item, e)}
                            className="absolute top-full right-0 z-30 mt-2 w-80 space-y-3 rounded-xl border border-line bg-card p-4 shadow-[var(--shadow-popover)]"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold text-ink">
                                SOC Case Triage Details
                              </span>
                              <button
                                type="button"
                                aria-label="Close triage details"
                                onClick={() => setTriagePopoverId(null)}
                                className="rounded p-0.5 text-muted hover:bg-well hover:text-ink"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </div>

                            <div className="grid grid-cols-2 gap-2.5">
                              <div>
                                <label
                                  htmlFor={`soc-pop-status-${item.auditId}`}
                                  className="ledger-label"
                                >
                                  Status
                                </label>
                                <select
                                  id={`soc-pop-status-${item.auditId}`}
                                  value={triageDraftStatus}
                                  onChange={(e) =>
                                    setTriageDraftStatus(e.target.value as SocTriageStatus)
                                  }
                                  className="ledger-input h-8 py-1 text-xs"
                                >
                                  {SOC_TRIAGE_OPTIONS.map((opt) => (
                                    <option key={opt.value} value={opt.value}>
                                      {opt.label}
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div>
                                <label
                                  htmlFor={`soc-pop-assignee-${item.auditId}`}
                                  className="ledger-label"
                                >
                                  Assignee Email
                                </label>
                                <input
                                  id={`soc-pop-assignee-${item.auditId}`}
                                  type="email"
                                  placeholder="analyst@company.com"
                                  value={triageDraftAssignee}
                                  onChange={(e) => setTriageDraftAssignee(e.target.value)}
                                  className="ledger-input h-8 text-xs"
                                />
                              </div>
                            </div>

                            <div>
                              <label
                                htmlFor={`soc-pop-ticket-${item.auditId}`}
                                className="ledger-label"
                              >
                                Ticket URL (Optional)
                              </label>
                              <input
                                id={`soc-pop-ticket-${item.auditId}`}
                                type="url"
                                placeholder="https://jira.company.com/browse/SEC-42"
                                value={triageDraftTicketUrl}
                                onChange={(e) => setTriageDraftTicketUrl(e.target.value)}
                                className="ledger-input h-8 font-mono-tabular text-xs"
                              />
                            </div>

                            <div>
                              <label
                                htmlFor={`soc-pop-note-${item.auditId}`}
                                className="ledger-label"
                              >
                                Resolution Notes (Optional)
                              </label>
                              <textarea
                                id={`soc-pop-note-${item.auditId}`}
                                rows={2}
                                maxLength={2000}
                                placeholder="Findings reviewed; false positive test fixture…"
                                value={triageDraftNote}
                                onChange={(e) => setTriageDraftNote(e.target.value)}
                                className="ledger-input resize-none text-xs"
                              />
                            </div>

                            <div className="flex items-center justify-end gap-2 pt-1">
                              <button
                                type="button"
                                onClick={() => setTriagePopoverId(null)}
                                className="ledger-btn-secondary h-7 px-2.5 text-[11px]"
                              >
                                Cancel
                              </button>
                              <button
                                type="submit"
                                disabled={isUpdatingTriage}
                                className="ledger-btn-primary h-7 px-3 text-[11px]"
                              >
                                {isUpdatingTriage ? 'Saving…' : 'Save Triage'}
                              </button>
                            </div>
                          </form>
                        ) : null}
                      </div>
                    </div>

                    {currentTriage &&
                    (currentTriage.resolutionNote || currentTriage.assigneeEmail) ? (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line/70 bg-paper/50 px-4 py-1.5 text-[11px] text-mid">
                        {currentTriage.assigneeEmail ? (
                          <span className="font-mono-tabular">
                            Assignee:{' '}
                            <strong className="font-medium text-ink">
                              {currentTriage.assigneeEmail}
                            </strong>
                          </span>
                        ) : null}
                        {currentTriage.resolutionNote ? (
                          <span className="truncate">
                            Note: <span className="text-ink">{currentTriage.resolutionNote}</span>
                          </span>
                        ) : null}
                        <span className="ml-auto font-mono-tabular text-[10.5px] text-muted">
                          Updated {formatDateTime(currentTriage.updatedAt)} by{' '}
                          {currentTriage.updatedBy}
                        </span>
                      </div>
                    ) : null}

                    {isOpen ? (
                      <div className="grid grid-cols-1 gap-4 border-t border-line bg-paper p-4 lg:grid-cols-2">
                        <div>
                          <p className="mb-1.5 text-[11px] font-semibold tracking-wider text-muted uppercase">
                            Redacted Prompt Payload (SDP Sanitized)
                            {isLoadingBody ? ' · Loading full record…' : ''}
                          </p>
                          <div className="max-h-56 overflow-auto rounded-lg border border-line bg-card p-3 font-mono-tabular text-[11.5px] leading-relaxed text-ink whitespace-pre-wrap">
                            <HighlightedRedactedText text={fullItem.redactedPromptJson} />
                          </div>
                        </div>
                        <div>
                          <p className="mb-1.5 text-[11px] font-semibold tracking-wider text-muted uppercase">
                            Redacted Model Response
                          </p>
                          <div className="max-h-56 overflow-auto rounded-lg border border-line bg-card p-3 font-mono-tabular text-[11.5px] leading-relaxed text-ink whitespace-pre-wrap">
                            <HighlightedRedactedText text={fullItem.redactedResponseText} />
                          </div>
                        </div>
                      </div>
                    ) : null}
                  </article>
                );
              })}
              {socTotal > pageSize || page > 1 ? (
                <div className="preline-card overflow-hidden">
                  <PaginationBar
                    page={page}
                    pageSize={pageSize}
                    total={socTotal}
                    totalPages={Math.max(1, Math.ceil(socTotal / pageSize))}
                    itemLabel="audit records"
                    onPageChange={setPage}
                    onPageSizeChange={(sz) => {
                      setPageSize(sz);
                      setPage(1);
                    }}
                  />
                </div>
              ) : null}
            </>
          )}
        </section>
      ) : plane === 'admin' ? (
        /* Admin Change Audit Trail */
        <section className="preline-card overflow-hidden" data-testid="admin-audit-table">
          {adminEvents.length === 0 ? (
            <PrelineEmptyState
              title="No admin changes recorded yet"
              description="Administrative actions such as policy edits, bulk caps, top-up decisions, model updates, and user revocations appear here automatically."
            />
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[780px] table-fixed border-collapse text-left text-xs">
                  <thead>
                    <tr>
                      <th className="ledger-th w-[155px]">Timestamp</th>
                      <th className="ledger-th w-[230px]">Actor</th>
                      <th className="ledger-th w-[170px]">Action</th>
                      <th className="ledger-th w-[220px]">Target</th>
                      <th className="ledger-th">Details</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {adminEvents.map((ev) => {
                      const isExpanded = Boolean(expandedAdminIds[ev.auditId]);
                      return (
                        <React.Fragment key={ev.auditId}>
                          <tr
                            data-testid={`admin-audit-row-${ev.auditId}`}
                            onClick={() =>
                              setExpandedAdminIds((prev) => ({
                                ...prev,
                                [ev.auditId]: !prev[ev.auditId],
                              }))
                            }
                            className="cursor-pointer transition-colors hover:bg-surface-hover"
                          >
                            <td className="px-3.5 py-2.5 font-mono-tabular text-[11px] text-muted whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                {isExpanded ? (
                                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" />
                                ) : (
                                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" />
                                )}
                                <span>{formatDateTime(ev.eventTs)}</span>
                              </div>
                            </td>
                            <td className="px-3.5 py-2.5">
                              <p
                                className="truncate font-mono-tabular text-[11.5px] font-medium text-ink"
                                title={ev.actorEmail}
                              >
                                {ev.actorEmail}
                              </p>
                              {ev.actorRole ? (
                                <p className="truncate font-mono-tabular text-[10px] text-muted">
                                  {ev.actorRole}
                                </p>
                              ) : null}
                            </td>
                            <td className="px-3.5 py-2.5 whitespace-nowrap">
                              <StatusTag label={ev.action} tone="cobalt" mono />
                            </td>
                            <td className="px-3.5 py-2.5 font-mono-tabular text-[11px]">
                              <span
                                className="block truncate"
                                title={`${ev.targetType}: ${ev.targetId}`}
                              >
                                <span className="text-muted">{ev.targetType}:</span>{' '}
                                <span className="text-ink">{ev.targetId}</span>
                              </span>
                            </td>
                            <td className="px-3.5 py-2.5 font-mono-tabular text-[11px] text-mid">
                              <span className="block truncate" title={ev.summary || ev.afterJson || ''}>
                                {ev.summary || ev.afterJson || '—'}
                              </span>
                            </td>
                          </tr>
                          {isExpanded ? (
                            <tr
                              data-testid={`admin-audit-detail-${ev.auditId}`}
                              className="bg-paper/70"
                            >
                              <td colSpan={5} className="px-5 py-3 text-[11.5px]">
                                <div className="space-y-2.5">
                                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono-tabular text-[11px] text-muted">
                                    <span>
                                      Client IP:{' '}
                                      <strong className="font-medium text-ink">
                                        {ev.clientIp || '—'}
                                      </strong>
                                    </span>
                                    <span>
                                      Request ID:{' '}
                                      <strong className="font-medium text-ink">
                                        {ev.requestId || '—'}
                                      </strong>
                                    </span>
                                    {ev.authSource ? (
                                      <span>
                                        Auth:{' '}
                                        <strong className="font-medium text-ink">
                                          {ev.authSource}
                                        </strong>
                                      </span>
                                    ) : null}
                                    {ev.buId ? (
                                      <span>
                                        BU:{' '}
                                        <strong className="font-medium text-ink">{ev.buId}</strong>
                                      </span>
                                    ) : null}
                                    {ev.userAgent ? (
                                      <span className="max-w-[360px] truncate" title={ev.userAgent}>
                                        UA: <span className="text-mid">{ev.userAgent}</span>
                                      </span>
                                    ) : null}
                                  </div>
                                  {ev.summary ? (
                                    <p className="text-xs leading-relaxed text-ink">{ev.summary}</p>
                                  ) : null}
                                  {ev.beforeJson || ev.afterJson ? (
                                    <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
                                      {ev.beforeJson ? (
                                        <div>
                                          <p className="mb-1 text-[10px] font-semibold tracking-wider text-muted uppercase">
                                            Before
                                          </p>
                                          <pre className="max-h-36 overflow-auto rounded-lg border border-line bg-card p-2.5 font-mono-tabular text-[11px] text-mid whitespace-pre-wrap">
                                            {ev.beforeJson}
                                          </pre>
                                        </div>
                                      ) : null}
                                      {ev.afterJson ? (
                                        <div>
                                          <p className="mb-1 text-[10px] font-semibold tracking-wider text-muted uppercase">
                                            After
                                          </p>
                                          <pre className="max-h-36 overflow-auto rounded-lg border border-line bg-card p-2.5 font-mono-tabular text-[11px] text-ink whitespace-pre-wrap">
                                            {ev.afterJson}
                                          </pre>
                                        </div>
                                      ) : null}
                                    </div>
                                  ) : null}
                                </div>
                              </td>
                            </tr>
                          ) : null}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {adminTotal > pageSize || page > 1 ? (
                <PaginationBar
                  page={page}
                  pageSize={pageSize}
                  total={adminTotal}
                  totalPages={Math.max(1, Math.ceil(adminTotal / pageSize))}
                  itemLabel="admin events"
                  onPageChange={setPage}
                  onPageSizeChange={(sz) => {
                    setPageSize(sz);
                    setPage(1);
                  }}
                />
              ) : null}
            </>
          )}
        </section>
      ) : (
        /* Live Gateway Budget Alerts Ledger (SQL + Redis agy:alerts:recent) */
        <section className="preline-card overflow-hidden" data-testid="gateway-alerts-table">
          {alerts.length === 0 ? (
            <PrelineEmptyState
              title="No budget threshold alerts match"
              description="Deduplicated 70%, 85%, 90% auto-downgrade, and 100% hard-stop alerts emitted by the LiteLLM Gateway appear here automatically."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[820px] border-collapse text-left text-xs">
                <thead>
                  <tr>
                    <th className="ledger-th">Timestamp</th>
                    <th className="ledger-th">Scope</th>
                    <th className="ledger-th">Threshold / Actual</th>
                    <th className="ledger-th text-right">Spend / Effective Cap</th>
                    <th className="ledger-th">Model / Engineer</th>
                    <th className="ledger-th">Action</th>
                    <th className="ledger-th text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {alerts.map((alert) => {
                    const alertDot =
                      alert.actionTaken === 'BLOCK'
                        ? 'bg-red-500 dark:bg-red-400'
                        : alert.actionTaken === 'DOWNGRADE'
                          ? 'bg-orange-500 dark:bg-orange-400'
                          : 'bg-amber-500 dark:bg-amber-400';

                    return (
                      <tr
                        key={alert.alertId}
                        data-testid={`alert-row-${alert.alertId}`}
                        className={`transition-colors hover:bg-surface-hover ${
                          alert.acknowledged ? 'opacity-70' : ''
                        }`}
                      >
                        <td className="px-3 py-3 font-mono-tabular text-[11px] text-muted whitespace-nowrap">
                          {formatDateTime(alert.eventTs)}
                        </td>
                        <td className="max-w-[175px] px-3 py-3">
                          <p className="truncate font-semibold text-ink">{alert.scopeName}</p>
                          <p className="truncate font-mono-tabular text-[10.5px] text-muted">
                            {formatScopeLabel(alert.scopeType)} · {alert.scopeId}
                          </p>
                        </td>
                        <td className="px-3 py-3 font-mono-tabular whitespace-nowrap">
                          <span className="font-semibold text-ink">≥{alert.thresholdPct}%</span>
                          <span className="ml-1.5 text-mid">
                            ({alert.actualPct.toFixed(1)}% actual)
                          </span>
                        </td>
                        <td className="px-3 py-3 text-right font-mono-tabular whitespace-nowrap">
                          <span className="font-semibold text-ink">
                            {formatCurrency(alert.spendUsd, 2)}
                          </span>
                          <span className="text-muted">
                            {' '}
                            / {formatCurrency(alert.effectiveLimitUsd, 0)}
                          </span>
                        </td>
                        <td className="max-w-[165px] px-3 py-3 font-mono-tabular text-[11px]">
                          <p className="truncate text-ink">{alert.requestedModel}</p>
                          {alert.userEmail ? (
                            <p className="truncate text-[10.5px] text-muted">
                              {alert.userEmail}
                            </p>
                          ) : null}
                        </td>
                        <td className="px-3 py-3 whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <span
                              aria-hidden="true"
                              className={`h-2 w-2 shrink-0 rounded-[2px] ${alertDot}`}
                            />
                            <BudgetDecisionTag
                              decision={
                                alert.actionTaken === 'BLOCK'
                                  ? 'BLOCK'
                                  : alert.actionTaken === 'DOWNGRADE'
                                    ? 'DOWNGRADE'
                                    : 'ALLOW'
                              }
                            />
                          </div>
                        </td>
                        <td className="px-3 py-3 text-right whitespace-nowrap">
                          {alert.acknowledged ? (
                            <StatusTag label="Acknowledged" tone="neutral" />
                          ) : (
                            <button
                              type="button"
                              id={`ack-alert-${alert.alertId}`}
                              data-testid={`ack-alert-${alert.alertId}`}
                              disabled={ackingAlertId === alert.alertId}
                              onClick={() => void handleAckAlert(alert)}
                              className="ledger-btn-secondary h-7 px-2.5 py-0 text-[11.5px] text-plot"
                            >
                              <Check className="h-3 w-3" aria-hidden="true" />
                              {ackingAlertId === alert.alertId ? 'Saving…' : 'Acknowledge'}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <TraceWaterfallDrawer
        traceId={selectedTraceId}
        onClose={() => setSelectedTraceId(null)}
      />
    </div>
  );
}
