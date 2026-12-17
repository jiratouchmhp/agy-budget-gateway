import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BudgetStatus,
  ChargebackReportResponse,
  FinOpsDigestPayload,
  FinOpsEfficiencyResponse,
  HierarchyTreeResponse,
  ModelCatalogEntry,
  OpsCapabilities,
  ScopeType,
  ScopeUsageRow,
  TelemetrySourceId,
  TokenUsageAnalyticsResponse,
  ToolCategory,
  ToolTelemetrySource,
  UsageTimeRange,
  UserRole,
} from '@agy/shared';
import {
  AlertTriangle,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  TrendingDown,
  TrendingUp,
  Users,
  X,
} from 'lucide-react';
import {
  acknowledgeBudgetAlert,
  buildToolAnalyticsExportCsvUrl,
  buildTopSpendersCsvUrl,
  buildUsageExportCsvUrl,
  decideTopUp,
  getFinOpsChargeback,
  getFinOpsDigestPreview,
  getFinOpsEfficiency,
  getHierarchy,
  getModels,
  getToolUsageAnalytics,
  getTopSpenders,
  getUsageAnalytics,
  type ExtendedToolUsageAnalyticsResponse,
  type TopSpendersLeaderboardResponse,
} from '../api/client';
import { AsyncScopePicker, type ScopeSelection } from '../components/AsyncScopePicker';
import { BudgetBar } from '../components/BudgetBar';
import {
  AdoptionFunnelTile,
  HourlyDemandTile,
  SpendDistributionTile,
  SpendTrendHeroPanel,
} from '../components/charts/ExecutiveCharts';
import {
  ActivityHeatmapPanel,
  ExpandableModelAttributionList,
  LiveVelocityCard,
  TelemetryHealthPopover,
} from '../components/charts/TokenMonitorWidgets';
import { ChargebackFocusTab } from '../components/finops/ChargebackFocusTab';
import { FinOpsEfficiencyTab } from '../components/finops/FinOpsEfficiencyTab';
import { ToolsUsageTab } from '../components/finops/ToolsUsageTab';
import { WhatIfSimulatorTab } from '../components/finops/WhatIfSimulatorTab';
import { ModelVendorIcon } from '../components/icons/BrandIcons';
import { DownloadIcon, RefreshCwIcon } from '../components/icons/ShadcnIcons';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { PaginationBar } from '../components/PaginationBar';
import { PolicyDrawer, type PolicyTarget } from '../components/PolicyDrawer';
import { BudgetDecisionTag, ReconciliationStatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { cn } from '../utils/cn';
import {
  formatCurrency,
  formatDateTime,
  formatDisplayCurrency,
  formatPercent,
  formatScopeLabel,
  formatShortDate,
  formatTokens,
  formatUsdSubtitle,
} from '../utils/format';

type ProviderFilter = 'all' | 'google' | 'anthropic' | 'openai' | 'xai';
type ChildSort = 'spend_desc' | 'tokens_desc' | 'requests_desc' | 'name_asc';
type TopSpendersSort = 'spend_desc' | 'utilization_desc' | 'tokens_desc' | 'requests_desc' | 'name_asc';
type BreakdownTab = 'scope' | 'model' | 'daily';
type GovernanceCardTab = 'approvals' | 'alerts';
type AdoptionCardTab = 'funnel' | 'distribution';
type DashboardViewTab = 'overview' | 'efficiency' | 'tools' | 'simulator' | 'chargeback';

const DEEP_TELEMETRY_STORAGE_KEY = 'agy.dashboard.deepOpen';

export interface DashboardScopeSelection {
  scopeType: ScopeType;
  scopeId: string;
}

const RANGE_OPTIONS: Array<{ id: UsageTimeRange; label: string }> = [
  { id: '7d', label: '7D' },
  { id: '14d', label: '14D' },
  { id: '30d', label: '30D' },
  { id: 'mtd', label: 'MTD' },
  { id: 'last_month', label: 'Last mo' },
];

function buildRecentMonthOptions(count = 12): Array<{ value: string; label: string }> {
  const now = new Date();
  const out: Array<{ value: string; label: string }> = [];
  for (let i = 0; i < count; i += 1) {
    const dt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const label = dt.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
    out.push({ value: `${y}-${m}`, label });
  }
  return out;
}

interface DashboardPageProps {
  capabilities?: OpsCapabilities | null;
  approverEmail?: string | null;
  userRole?: UserRole | null;
  userTeamId?: string | null;
  isOrgAdmin?: boolean;
  onboardingCompleted?: boolean;
  initialScope?: DashboardScopeSelection | null;
  onScopeChange?: (next: DashboardScopeSelection | null) => void;
  range?: UsageTimeRange;
  onRangeChange?: (next: UsageTimeRange) => void;
  month?: string | null;
  onMonthChange?: (next: string | null) => void;
  telemetrySource?: TelemetrySourceId;
  onTelemetrySourceChange?: (next: TelemetrySourceId) => void;
  onNavigate: (
    section: 'budgets' | 'gateway' | 'access',
    opts?: {
      budgetsTab?: 'structure' | 'people' | 'approvals';
      statusFilter?: 'all' | BudgetStatus;
      gatewayTab?: 'models' | 'console' | 'ops';
      accessTab?: 'identity' | 'keys' | 'audit';
      auditPlane?: 'finops' | 'tools' | 'soc' | 'alerts' | 'admin';
    },
  ) => void;
  onOpenOnboarding?: () => void;
  onPendingTopupsChange?: (count: number) => void;
}

export function DashboardPage({
  capabilities,
  approverEmail,
  userRole = null,
  userTeamId = null,
  isOrgAdmin = false,
  onboardingCompleted = true,
  initialScope = null,
  onScopeChange,
  range: controlledRange,
  onRangeChange,
  month: controlledMonth,
  onMonthChange,
  telemetrySource: controlledSource,
  onTelemetrySourceChange,
  onNavigate,
  onOpenOnboarding,
  onPendingTopupsChange,
}: DashboardPageProps) {
  const { pushToast } = useToast();
  const isTeamManager = userRole === 'team_manager';
  const isBuAdmin = userRole === 'bu_admin';
  const canEditPolicy =
    !userRole || userRole === 'org_admin' || userRole === 'bu_admin' || userRole === 'team_manager';

  const [tree, setTree] = useState<HierarchyTreeResponse | null>(null);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [scopeType, setScopeType] = useState<ScopeType>(
    initialScope?.scopeType ?? (isTeamManager ? 'team' : isBuAdmin ? 'bu' : 'org'),
  );
  const [scopeId, setScopeId] = useState<string>(
    initialScope?.scopeId ?? (isTeamManager && userTeamId ? userTeamId : ''),
  );
  const [scopeLabel, setScopeLabel] = useState<string>(
    isTeamManager ? 'My Team' : isBuAdmin ? 'My Business Unit' : 'Organization',
  );

  const [localRange, setLocalRange] = useState<UsageTimeRange>('14d');
  const [localMonth, setLocalMonth] = useState<string | null>(null);
  const [localSource, setLocalSource] = useState<TelemetrySourceId>('all');
  const range = controlledRange ?? localRange;
  const month = controlledMonth !== undefined ? controlledMonth : localMonth;
  const source = controlledSource ?? localSource;

  const setRange = (next: UsageTimeRange) => {
    setLocalRange(next);
    onRangeChange?.(next);
    setLocalMonth(null);
    onMonthChange?.(null);
  };
  const setMonth = (next: string | null) => {
    setLocalMonth(next);
    onMonthChange?.(next);
  };
  const setSource = (next: TelemetrySourceId) => {
    setLocalSource(next);
    onTelemetrySourceChange?.(next);
  };

  const [provider, setProvider] = useState<ProviderFilter>('all');
  const [dashTab, setDashTab] = useState<DashboardViewTab>(() => {
    if (typeof window === 'undefined') return 'overview';
    const raw = new URLSearchParams(window.location.search).get('dashTab');
    return raw === 'efficiency' || raw === 'tools' || raw === 'simulator' || raw === 'chargeback'
      ? raw
      : 'overview';
  });
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>('scope');
  const [adoptionTab, setAdoptionTab] = useState<AdoptionCardTab>('funnel');
  const [governanceTab, setGovernanceTab] = useState<GovernanceCardTab>('approvals');
  const [efficiencyData, setEfficiencyData] = useState<FinOpsEfficiencyResponse | null>(null);
  const [loadingEfficiency, setLoadingEfficiency] = useState(false);
  const [efficiencyError, setEfficiencyError] = useState<string | null>(null);
  const [chargebackData, setChargebackData] = useState<ChargebackReportResponse | null>(null);
  const [digestPreview, setDigestPreview] = useState<FinOpsDigestPayload | null>(null);
  const [loadingChargeback, setLoadingChargeback] = useState(false);
  const [chargebackError, setChargebackError] = useState<string | null>(null);
  const [toolsData, setToolsData] = useState<ExtendedToolUsageAnalyticsResponse | null>(null);
  const [loadingTools, setLoadingTools] = useState(false);
  const [toolsError, setToolsError] = useState<string | null>(null);
  const [toolCategoryFilter, setToolCategoryFilter] = useState<'all' | ToolCategory>('all');
  const [toolSourceFilter, setToolSourceFilter] = useState<'all' | ToolTelemetrySource>('all');
  const [toolSearch, setToolSearch] = useState('');
  const [toolSortBy, setToolSortBy] = useState<
    'invocations_desc' | 'spend_desc' | 'error_rate_desc' | 'latency_desc' | 'name_asc'
  >('invocations_desc');
  const [toolPage, setToolPage] = useState(1);
  const [toolPageSize, setToolPageSize] = useState(25);
  const [deepOpen, setDeepOpen] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(DEEP_TELEMETRY_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });

  // Server-paginated breakdown table state (1,000+ user ready)
  const [childSearch, setChildSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [childSort, setChildSort] = useState<ChildSort>('spend_desc');
  const [childPage, setChildPage] = useState(1);
  const [childPageSize, setChildPageSize] = useState(25);

  // Server-paginated Top Spenders leaderboard state (Workstream 6B)
  const [topSpenders, setTopSpenders] = useState<TopSpendersLeaderboardResponse | null>(null);
  const [loadingTopSpenders, setLoadingTopSpenders] = useState(false);
  const [topSpendersError, setTopSpendersError] = useState<string | null>(null);
  const [topSpendersSearch, setTopSpendersSearch] = useState('');
  const [debouncedTopSpendersSearch, setDebouncedTopSpendersSearch] = useState('');
  const [topSpendersSort, setTopSpendersSort] = useState<TopSpendersSort>('spend_desc');
  const [topSpendersPage, setTopSpendersPage] = useState(1);
  const [topSpendersPageSize, setTopSpendersPageSize] = useState(10);
  const [exportingTopSpendersCsv, setExportingTopSpendersCsv] = useState(false);
  const topSpendersAbortRef = useRef<AbortController | null>(null);

  const [data, setData] = useState<TokenUsageAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [exportingCsv, setExportingCsv] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [ackingAlertId, setAckingAlertId] = useState<string | null>(null);
  const [policyTarget, setPolicyTarget] = useState<PolicyTarget | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const monthOptions = useMemo(() => buildRecentMonthOptions(12), []);

  useEffect(() => {
    try {
      window.localStorage.setItem(DEEP_TELEMETRY_STORAGE_KEY, deepOpen ? '1' : '0');
    } catch {
      // Ignore storage errors
    }
  }, [deepOpen]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedSearch(childSearch.trim());
      setChildPage(1);
    }, 200);
    return () => window.clearTimeout(t);
  }, [childSearch]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedTopSpendersSearch(topSpendersSearch.trim());
      setTopSpendersPage(1);
    }, 200);
    return () => window.clearTimeout(t);
  }, [topSpendersSearch]);

  useEffect(() => {
    if (!initialScope) return;
    if (isTeamManager && (initialScope.scopeType === 'org' || initialScope.scopeType === 'bu')) {
      setScopeType('team');
      if (userTeamId) setScopeId(userTeamId);
      return;
    }
    setScopeType(initialScope.scopeType);
    setScopeId(initialScope.scopeId);
    setChildPage(1);
  }, [initialScope, isTeamManager, userTeamId]);

  const loadStructure = useCallback(async () => {
    try {
      const [h, m] = await Promise.all([
        getHierarchy({ includeUsers: false }),
        getModels().catch(() => []),
      ]);
      setTree(h);
      setModels(m);
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    void loadStructure();
  }, [loadStructure]);

  const loadDashboard = useCallback(
    async (silent = false) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      if (silent || data !== null) setRefreshing(true);
      else setLoading(true);
      setError(null);

      try {
        const res = await getUsageAnalytics(
          {
            scopeType: scopeId ? scopeType : undefined,
            scopeId: scopeId || undefined,
            range,
            month: month || undefined,
            source,
            provider,
            childSearch: debouncedSearch || undefined,
            childSort,
            childPage,
            childPageSize,
          },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setData(res);
        setScopeLabel(res.scope.scopeName);
        if (!scopeId && res.scope.scopeId) {
          setScopeType(res.scope.scopeType);
          setScopeId(res.scope.scopeId);
        }
        if (res.guardrails) {
          onPendingTopupsChange?.(res.guardrails.pendingTopupsCount);
        }
      } catch (err) {
        if ((err as Error)?.name === 'AbortError' || controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Failed to load dashboard telemetry');
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      scopeType,
      scopeId,
      range,
      month,
      source,
      provider,
      debouncedSearch,
      childSort,
      childPage,
      childPageSize,
      onPendingTopupsChange,
    ],
  );

  useEffect(() => {
    void loadDashboard(false);
    return () => {
      abortRef.current?.abort();
    };
  }, [loadDashboard]);

  // Sync dashTab to URL query parameter
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (dashTab === 'overview') params.delete('dashTab');
    else params.set('dashTab', dashTab);
    const qs = params.toString();
    const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`;
    window.history.replaceState({}, '', nextUrl);
  }, [dashTab]);

  const loadEfficiency = useCallback(async () => {
    setLoadingEfficiency(true);
    setEfficiencyError(null);
    try {
      const res = await getFinOpsEfficiency({
        scopeType: scopeId ? scopeType : undefined,
        scopeId: scopeId || undefined,
        range,
        month: month || undefined,
        source,
        provider,
      });
      setEfficiencyData(res);
    } catch (err) {
      setEfficiencyError(err instanceof Error ? err.message : 'Failed to load FinOps efficiency telemetry');
    } finally {
      setLoadingEfficiency(false);
    }
  }, [scopeType, scopeId, range, month, source, provider]);

  const loadTopSpenders = useCallback(async () => {
    topSpendersAbortRef.current?.abort();
    const controller = new AbortController();
    topSpendersAbortRef.current = controller;
    setLoadingTopSpenders(true);
    setTopSpendersError(null);
    try {
      const res = await getTopSpenders(
        {
          scopeType: scopeId ? scopeType : undefined,
          scopeId: scopeId || undefined,
          range,
          month: month || undefined,
          source,
          search: debouncedTopSpendersSearch || undefined,
          sortBy: topSpendersSort,
          page: topSpendersPage,
          pageSize: topSpendersPageSize,
        },
        { signal: controller.signal },
      );
      if (!controller.signal.aborted) {
        setTopSpenders(res);
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || controller.signal.aborted) return;
      setTopSpendersError(
        err instanceof Error ? err.message : 'Unable to load top spenders leaderboard',
      );
    } finally {
      if (!controller.signal.aborted) {
        setLoadingTopSpenders(false);
      }
    }
  }, [
    scopeType,
    scopeId,
    range,
    month,
    source,
    debouncedTopSpendersSearch,
    topSpendersSort,
    topSpendersPage,
    topSpendersPageSize,
  ]);

  useEffect(() => {
    if (dashTab === 'overview') {
      void loadTopSpenders();
    }
    return () => {
      topSpendersAbortRef.current?.abort();
    };
  }, [dashTab, loadTopSpenders]);

  const loadChargeback = useCallback(async () => {
    setLoadingChargeback(true);
    setChargebackError(null);
    try {
      // DASH-03: Scope Chargeback BvA strictly to calendar months (MTD, Last Month, or explicit YYYY-MM)
      const cbRange: UsageTimeRange = month ? 'mtd' : range === 'last_month' ? 'last_month' : 'mtd';
      const cbScopeType: 'org' | 'bu' | 'team' =
        scopeType === 'team' ? 'team' : scopeType === 'bu' ? 'bu' : 'org';
      const cbScopeId = cbScopeType === 'org' ? undefined : scopeId || undefined;
      const [cb, dg] = await Promise.all([
        getFinOpsChargeback({
          scopeType: cbScopeType,
          scopeId: cbScopeId,
          range: cbRange,
          month: month || undefined,
          source,
          provider,
        }),
        getFinOpsDigestPreview({
          scopeType: cbScopeType,
          scopeId: cbScopeId,
          range: cbRange,
          month: month || undefined,
        }).catch(() => null),
      ]);
      setChargebackData(cb);
      setDigestPreview(dg);
    } catch (err) {
      setChargebackError(err instanceof Error ? err.message : 'Failed to load chargeback report');
    } finally {
      setLoadingChargeback(false);
    }
  }, [scopeType, scopeId, range, month, source, provider]);

  const loadTools = useCallback(async () => {
    setLoadingTools(true);
    setToolsError(null);
    try {
      const res = await getToolUsageAnalytics({
        scopeType: scopeId ? scopeType : undefined,
        scopeId: scopeId || undefined,
        range,
        month: month || undefined,
        toolCategory: toolCategoryFilter,
        telemetrySource: toolSourceFilter,
        search: toolSearch.trim() || undefined,
        sortBy: toolSortBy,
        page: toolPage,
        pageSize: toolPageSize,
      });
      setToolsData(res);
    } catch (err) {
      setToolsError(err instanceof Error ? err.message : 'Failed to load tool usage telemetry');
    } finally {
      setLoadingTools(false);
    }
  }, [
    scopeType,
    scopeId,
    range,
    month,
    toolCategoryFilter,
    toolSourceFilter,
    toolSearch,
    toolSortBy,
    toolPage,
    toolPageSize,
  ]);

  useEffect(() => {
    if (dashTab === 'efficiency' || dashTab === 'simulator') {
      void loadEfficiency();
    } else if (dashTab === 'chargeback') {
      void loadChargeback();
    } else if (dashTab === 'tools') {
      const t = window.setTimeout(() => {
        void loadTools();
      }, 100);
      return () => window.clearTimeout(t);
    }
  }, [dashTab, loadEfficiency, loadChargeback, loadTools]);

  function openPolicyByScope(targetType: ScopeType, targetId: string) {
    if (!tree) return;
    const primaryOrg = tree.organizations[0];
    if (!primaryOrg) return;
    if (targetType === 'org') {
      setPolicyTarget({
        scopeType: 'org',
        scopeId: primaryOrg.orgId,
        scopeName: primaryOrg.name,
        policy: primaryOrg.policy,
        monthlySpendUsd: primaryOrg.monthlySpendUsd,
        activeTopupUsd: primaryOrg.activeTopupUsd,
        parentLimitUsd: null,
      });
      return;
    }
    if (targetType === 'bu') {
      const bu = primaryOrg.businessUnits.find((b) => b.buId === targetId);
      if (!bu) return;
      setPolicyTarget({
        scopeType: 'bu',
        scopeId: bu.buId,
        scopeName: bu.name,
        policy: bu.policy,
        monthlySpendUsd: bu.monthlySpendUsd,
        activeTopupUsd: bu.activeTopupUsd,
        parentLimitUsd: primaryOrg.policy.monthlyUncapped ? null : primaryOrg.effectiveLimitUsd,
      });
      return;
    }
    if (targetType === 'team') {
      for (const bu of primaryOrg.businessUnits) {
        const tm = bu.teams.find((t) => t.teamId === targetId);
        if (tm) {
          setPolicyTarget({
            scopeType: 'team',
            scopeId: tm.teamId,
            scopeName: tm.name,
            policy: tm.policy,
            monthlySpendUsd: tm.monthlySpendUsd,
            activeTopupUsd: tm.activeTopupUsd,
            parentLimitUsd: bu.policy.monthlyUncapped ? null : bu.effectiveLimitUsd,
          });
          return;
        }
      }
    }
    onNavigate('budgets', { budgetsTab: 'people' });
  }

  function applyScope(nextType: ScopeType, nextId: string, nextLabel?: string) {
    if (isTeamManager && (nextType === 'org' || nextType === 'bu')) return;
    if (isBuAdmin && nextType === 'org') return;
    setScopeType(nextType);
    setScopeId(nextId);
    if (nextLabel) setScopeLabel(nextLabel);
    setChildPage(1);
    setChildSearch('');
    setTopSpendersPage(1);
    onScopeChange?.({ scopeType: nextType, scopeId: nextId });
  }

  function handlePickerChange(next: ScopeSelection) {
    applyScope(next.scopeType, next.scopeId, next.label);
  }

  function handleDrillRow(row: ScopeUsageRow) {
    if (row.scopeType === 'surface') return;
    applyScope(row.scopeType, row.scopeId, row.scopeName);
  }

  function handleOpenRowPolicy(row: ScopeUsageRow) {
    if (!tree || row.scopeType === 'surface') return;
    const primaryOrg = tree.organizations[0];
    if (!primaryOrg) return;
    if (row.scopeType === 'bu') {
      const bu = primaryOrg.businessUnits.find((b) => b.buId === row.scopeId);
      if (!bu) return;
      setPolicyTarget({
        scopeType: 'bu',
        scopeId: bu.buId,
        scopeName: bu.name,
        policy: bu.policy,
        monthlySpendUsd: bu.monthlySpendUsd,
        activeTopupUsd: bu.activeTopupUsd,
        parentLimitUsd: primaryOrg.policy.monthlyUncapped ? null : primaryOrg.effectiveLimitUsd,
      });
    } else if (row.scopeType === 'team') {
      for (const bu of primaryOrg.businessUnits) {
        const tm = bu.teams.find((t) => t.teamId === row.scopeId);
        if (tm) {
          setPolicyTarget({
            scopeType: 'team',
            scopeId: tm.teamId,
            scopeName: tm.name,
            policy: tm.policy,
            monthlySpendUsd: tm.monthlySpendUsd,
            activeTopupUsd: tm.activeTopupUsd,
            parentLimitUsd: bu.policy.monthlyUncapped ? null : bu.effectiveLimitUsd,
          });
          return;
        }
      }
    } else if (row.scopeType === 'user') {
      onNavigate('budgets', { budgetsTab: 'people' });
    }
  }

  async function handleQuickDecision(requestId: string, decision: 'approved' | 'rejected') {
    setDecidingId(requestId);
    try {
      await decideTopUp(requestId, {
        decision,
        ...(approverEmail ? { approverEmail } : {}),
        decisionNote:
          decision === 'approved' ? 'Approved from Dashboard' : 'Rejected from Dashboard',
      });
      pushToast({
        variant: decision === 'approved' ? 'success' : 'info',
        title: decision === 'approved' ? 'Top-up approved' : 'Top-up rejected',
        description:
          decision === 'approved'
            ? 'Temporary headroom synced across gateway nodes.'
            : 'Existing budget ceiling remains active.',
      });
      await loadDashboard(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Decision failed',
        description: err instanceof Error ? err.message : 'Unable to process request',
      });
    } finally {
      setDecidingId(null);
    }
  }

  async function handleQuickAckAlert(alertId: string) {
    setAckingAlertId(alertId);
    try {
      await acknowledgeBudgetAlert(alertId);
      pushToast({ variant: 'success', title: 'Alert acknowledged' });
      await loadDashboard(true);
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

  async function handleExportTopSpendersCsv() {
    if (!data) return;
    setExportingTopSpendersCsv(true);
    try {
      const exportUrl = buildTopSpendersCsvUrl({
        scopeType: data.scope.scopeType,
        scopeId: data.scope.scopeId,
        range,
        month: month || undefined,
        source,
        search: debouncedTopSpendersSearch || undefined,
        sortBy: topSpendersSort,
      });
      const res = await fetch(exportUrl, { credentials: 'include' });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const csvText = await res.text();
      const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `agy-top-spenders-${data.scope.scopeType}-${month || data.range}-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      pushToast({
        variant: 'success',
        title: 'Top Spenders CSV downloaded',
        description: `Exported top spenders leaderboard for ${data.scope.scopeName}.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'CSV export failed',
        description: err instanceof Error ? err.message : 'Unable to export Top Spenders CSV',
      });
    } finally {
      setExportingTopSpendersCsv(false);
    }
  }

  async function handleExportCsv() {
    if (!data) return;
    setExportingCsv(true);
    try {
      const exportUrl = buildUsageExportCsvUrl({
        scopeType: data.scope.scopeType,
        scopeId: data.scope.scopeId,
        range,
        month: month || undefined,
        source,
        provider,
      });
      const res = await fetch(exportUrl, { credentials: 'include' });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const csvText = await res.text();
      const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `agy-finops-${data.scope.scopeType}-${month || data.range}-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      pushToast({
        variant: 'success',
        title: 'Chargeback CSV downloaded',
        description: `Full unpaginated ROI & usage report for ${data.scope.scopeName}.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'CSV export failed',
        description: err instanceof Error ? err.message : 'Unable to export CSV',
      });
    } finally {
      setExportingCsv(false);
    }
  }

  if (loading && !data) return <LoadingLedger rows={5} />;
  if (error && !data) {
    return <ErrorBanner message={error} onRetry={() => void loadDashboard(false)} />;
  }
  if (!data) return null;

  const { summary, forecast, scope, roi, adoption, guardrails, previousPeriod, reconciliation } = data;
  const effectiveTimezone = data.timezone ?? 'UTC';
  const breadcrumbs = scope.breadcrumbs ?? [
    { scopeType: scope.scopeType, scopeId: scope.scopeId, scopeName: scope.scopeName },
  ];
  const allowedScopeTypes: ScopeType[] = isTeamManager
    ? ['team', 'user']
    : isBuAdmin
      ? ['bu', 'team', 'user']
      : ['org', 'bu', 'team', 'user'];

  const degradedSources = (data.sourceHealth ?? []).filter((s) => s.status === 'degraded');
  const pagination = data.childPagination ?? {
    page: 1,
    pageSize: data.byChildScope.length || 25,
    total: data.byChildScope.length,
    totalPages: 1,
  };

  const childHeaderLabel =
    data.childScopeType === 'bu'
      ? 'Business units'
      : data.childScopeType === 'team'
        ? 'Teams'
        : data.childScopeType === 'user'
          ? 'Engineers'
          : 'Client surfaces';

  const totalCostForBar = Math.max(summary.totalUsd, 0.000001);
  const mixSegments = [
    {
      label: 'Uncached In',
      share: summary.totalUsd > 0 ? (summary.inputCostUsd / totalCostForBar) * 100 : 0,
      usd: summary.inputCostUsd,
      fill: 'bg-blue-5',
    },
    {
      label: 'Output',
      share: summary.totalUsd > 0 ? (summary.outputCostUsd / totalCostForBar) * 100 : 0,
      usd: summary.outputCostUsd,
      fill: 'bg-blue-4',
    },
    {
      label: 'Thinking',
      share: summary.totalUsd > 0 ? (summary.thinkingCostUsd / totalCostForBar) * 100 : 0,
      usd: summary.thinkingCostUsd,
      fill: 'bg-blue-3',
    },
    {
      label: 'Cached In',
      share: summary.totalUsd > 0 ? (summary.cachedInputCostUsd / totalCostForBar) * 100 : 0,
      usd: summary.cachedInputCostUsd,
      fill: 'bg-blue-2',
    },
  ];

  const pendingTopups = data.pendingTopups ?? [];
  const recentAlerts = data.recentAlerts ?? [];
  const showSeatBenchmark =
    roi !== undefined &&
    roi.seatBenchmarkUsdPerUser > 0 &&
    roi.equivalentSeatCostUsd !== null &&
    roi.paygVsSeatsSavingsUsd !== null;
  const totalOptSaved =
    roi?.totalOptimizationSavingsUsd ?? summary.cacheSavingsUsd + summary.downgradeSavingsUsd;
  const isUserScope = scope.scopeType === 'user';
  const showAdoptionColumns = data.childScopeType === 'bu' || data.childScopeType === 'team';
  const isScopeUncapped = Boolean(
    scope.monthlyUncapped ||
      forecast.monthlyUncapped ||
      (scope as { uncapped?: boolean }).uncapped,
  );
  const isHistoricalWindow = Boolean(month || range === 'last_month');
  const isRollingWindow = !isHistoricalWindow && range !== 'mtd';
  const activeCurrencyCode = capabilities?.displayCurrency ?? 'USD';
  const kpiPrimarySpendUsd = isHistoricalWindow ? summary.totalUsd : forecast.mtdSpendUsd;

  return (
    <div
      className={cn('space-y-5 transition-opacity duration-150', refreshing && 'opacity-75')}
      data-testid="dashboard-page"
    >
      {/* Unified Header & Filter Bar */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
            <h1 className="text-[24px] leading-8 font-semibold tracking-[-0.02em] text-ink">
              Dashboard
            </h1>

            <div
              role="tablist"
              aria-label="FinOps dashboard section"
              className="inline-flex max-w-full overflow-x-auto no-scrollbar rounded-lg bg-well p-0.5 text-[12.5px]"
            >
              {(
                [
                  ['overview', 'Overview'],
                  ['efficiency', 'Efficiency & Waste'],
                  ['tools', 'Tools & Agent'],
                  ['simulator', 'What-If Simulator'],
                  ['chargeback', 'Chargeback & FOCUS'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  id={`dashboard-subtab-${id}`}
                  data-testid={`dashboard-subtab-${id}`}
                  role="tab"
                  aria-selected={dashTab === id}
                  onClick={() => setDashTab(id)}
                  className={cn(
                    'shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 font-medium transition-colors',
                    dashTab === id
                      ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>

            <AsyncScopePicker
              tree={tree}
              value={{
                scopeType: scope.scopeType,
                scopeId: scope.scopeId,
                label: scopeLabel,
              }}
              allowedScopeTypes={allowedScopeTypes}
              userTeamId={isTeamManager ? userTeamId : null}
              onChange={handlePickerChange}
            />

            {scope.clamped ? (
              <span className="rounded-md border border-line bg-well px-2 py-1 text-[11.5px] font-medium text-mid">
                Role-scoped
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isOrgAdmin && !onboardingCompleted && onOpenOnboarding ? (
              <button
                type="button"
                id="dashboard-resume-onboarding"
                onClick={onOpenOnboarding}
                className="ledger-btn-primary h-9 text-[13px]"
              >
                Finish setup
              </button>
            ) : null}

            {/* Timeframe Pills */}
            <div
              role="group"
              aria-label="Dashboard timeframe"
              className="inline-flex h-9 max-w-full items-center overflow-x-auto no-scrollbar rounded-lg bg-well p-0.5 text-[12.5px]"
            >
              {RANGE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  id={`dashboard-range-${opt.id}`}
                  data-testid={`dashboard-range-${opt.id}`}
                  onClick={() => setRange(opt.id)}
                  className={cn(
                    'shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 font-medium transition-colors',
                    !month && range === opt.id
                      ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {/* Historical Month Picker (YYYY-MM) */}
            <label className="relative flex h-9 items-center gap-1.5 rounded-lg border border-line bg-card px-2.5 text-[12.5px] font-medium text-mid hover:border-border-strong">
              <Calendar className="size-3.5 text-muted" strokeWidth={1.75} />
              <select
                id="dashboard-month-select"
                aria-label="Select billing month"
                value={month ?? ''}
                onChange={(e) => setMonth(e.target.value || null)}
                className="cursor-pointer appearance-none bg-transparent pr-1 text-[12.5px] font-medium text-ink focus:outline-none"
              >
                <option value="">Month…</option>
                {monthOptions.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>

            {/* Provider Filter */}
            <select
              id="dashboard-provider-filter"
              aria-label="Filter model provider"
              value={provider}
              onChange={(e) => setProvider(e.target.value as ProviderFilter)}
              className="h-9 rounded-lg border border-line bg-card px-2.5 text-[12.5px] font-medium text-ink focus:border-plot focus:outline-none"
            >
              <option value="all">All providers</option>
              <option value="google">1P Gemini</option>
              <option value="anthropic">Anthropic</option>
              <option value="openai">OpenAI</option>
              <option value="xai">xAI Grok</option>
            </select>

            {/* Quiet Data Health & Source Filter Popover */}
            <TelemetryHealthPopover
              activeSource={source}
              onSelectSource={(next) => {
                setSource(next);
                setChildPage(1);
              }}
              sourceHealth={data.sourceHealth}
              customVsLitellmDriftPct={data.customVsLitellmDriftPct}
              reconciliationStatus={reconciliation?.status}
              onOpenTelemetrySettings={
                isOrgAdmin || isBuAdmin
                  ? () => onNavigate('gateway', { gatewayTab: 'ops' })
                  : undefined
              }
            />

            {/* Unpaginated Chargeback CSV Export */}
            <button
              type="button"
              id="dashboard-export-csv"
              data-testid="dashboard-export-csv"
              disabled={exportingCsv}
              onClick={() => void handleExportCsv()}
              className="ledger-btn-secondary h-9 text-[12.5px]"
            >
              <DownloadIcon size={14} />
              {exportingCsv ? 'Exporting…' : 'CSV'}
            </button>

            <button
              type="button"
              id="dashboard-refresh-btn"
              onClick={() => {
                void loadDashboard(true);
                if (dashTab === 'overview') void loadTopSpenders();
                if (dashTab === 'efficiency' || dashTab === 'simulator') void loadEfficiency();
                if (dashTab === 'chargeback') void loadChargeback();
                if (dashTab === 'tools') void loadTools();
              }}
              disabled={refreshing || loadingEfficiency || loadingChargeback || loadingTools}
              aria-label="Refresh dashboard"
              className="grid size-9 place-items-center rounded-lg border border-line bg-card text-mid transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
            >
              <RefreshCwIcon
                size={15}
                spinning={refreshing || loadingEfficiency || loadingChargeback || loadingTools}
              />
            </button>
          </div>
        </div>

        {/* Interactive Scope Breadcrumb + Quiet Timestamp */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
          <nav aria-label="Scope breadcrumb" className="flex flex-wrap items-center gap-1 text-mid">
            {breadcrumbs.map((crumb, idx) => {
              const isLast = idx === breadcrumbs.length - 1;
              return (
                <span key={`${crumb.scopeType}-${crumb.scopeId}`} className="inline-flex items-center gap-1">
                  {idx > 0 ? <ChevronRight className="size-3.5 text-muted" strokeWidth={1.75} /> : null}
                  {isLast ? (
                    <span className="font-semibold text-ink">{crumb.scopeName}</span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => applyScope(crumb.scopeType, crumb.scopeId, crumb.scopeName)}
                      className="rounded px-1 py-0.5 hover:bg-well hover:text-ink"
                    >
                      {crumb.scopeName}
                    </button>
                  )}
                </span>
              );
            })}
            {scope.costCenter ? (
              <span className="ml-2 rounded bg-well px-1.5 py-0.5 font-mono-tabular text-[11px] text-muted">
                {scope.costCenter}
              </span>
            ) : null}
          </nav>

          <span
            className="inline-flex items-center gap-1.5 text-[11.5px] text-muted tabular-nums"
            title={`Generated ${data.generatedAt} · Reset timezone ${effectiveTimezone}`}
          >
            <Clock className="size-3" strokeWidth={1.75} />
            {effectiveTimezone} · {month ? `Billing ${month}` : `Cycle ${forecast.billingMonth}`} · Updated{' '}
            {formatDateTime(data.generatedAt)}
          </span>
        </div>
      </div>

      {/* Inline Contextual Warnings (only rendered when actionable) */}
      {error ? (
        <ErrorBanner
          message={`Showing last loaded snapshot — refresh failed: ${error}`}
          onRetry={() => void loadDashboard(true)}
        />
      ) : null}

      {forecast.anomalyDetected ? (
        <div
          role="alert"
          data-testid="dashboard-anomaly-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-status-alert-border bg-status-alert-bg/60 px-4 py-2.5 text-[12.5px] text-status-alert"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" strokeWidth={1.75} />
            <strong>Spend spike detected:</strong> Today ({formatCurrency(forecast.todaySpendUsd, 2)})
            is <strong className="font-mono-tabular">{forecast.anomalyRatio.toFixed(1)}×</strong>{' '}
            the 7-day rolling average ({formatCurrency(forecast.rolling7dAvgUsd, 2)}/day).
          </span>
          <div className="flex items-center gap-3">
            <span className="font-mono-tabular text-[12px] text-mid">{scope.scopeName}</span>
            {dashTab === 'overview' ? (
              <button
                type="button"
                onClick={() => setDashTab('efficiency')}
                className="font-semibold underline hover:opacity-80"
              >
                Inspect spike drivers →
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {degradedSources.length > 0 ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-alert-border bg-status-alert-bg/45 px-4 py-2 text-[12px] text-status-alert"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="size-3.5 shrink-0" strokeWidth={1.75} />
            <span>
              <strong>Telemetry notice:</strong>{' '}
              {degradedSources.map((s) => `${s.label}: ${s.note}`).join(' · ')}
            </span>
          </span>
          {isOrgAdmin || isBuAdmin ? (
            <button
              type="button"
              onClick={() => onNavigate('gateway', { gatewayTab: 'ops' })}
              className="font-medium underline hover:opacity-80"
            >
              Inspect sources
            </button>
          ) : null}
        </div>
      ) : null}

      {dashTab === 'efficiency' ? (
        loadingEfficiency && !efficiencyData ? (
          <LoadingLedger rows={5} />
        ) : efficiencyError && !efficiencyData ? (
          <ErrorBanner message={efficiencyError} onRetry={() => void loadEfficiency()} />
        ) : efficiencyData ? (
          <FinOpsEfficiencyTab
            data={efficiencyData}
            canEditPolicy={canEditPolicy}
            onJumpToSimulator={() => setDashTab('simulator')}
            onOpenScopePolicy={openPolicyByScope}
            onNavigate={onNavigate}
          />
        ) : null
      ) : dashTab === 'tools' ? (
        loadingTools && !toolsData ? (
          <LoadingLedger rows={5} />
        ) : toolsError && !toolsData ? (
          <ErrorBanner message={toolsError} onRetry={() => void loadTools()} />
        ) : toolsData ? (
          <ToolsUsageTab
            data={toolsData}
            categoryFilter={toolCategoryFilter}
            onCategoryFilterChange={(cat) => {
              setToolCategoryFilter(cat);
              setToolPage(1);
            }}
            sourceFilter={toolSourceFilter}
            onSourceFilterChange={(src) => {
              setToolSourceFilter(src);
              setToolPage(1);
            }}
            search={toolSearch}
            onSearchChange={(val) => {
              setToolSearch(val);
              setToolPage(1);
            }}
            sortBy={toolSortBy}
            onSortByChange={(val) => {
              setToolSortBy(val);
              setToolPage(1);
            }}
            page={toolPage}
            pageSize={toolPageSize}
            onPageChange={setToolPage}
            onPageSizeChange={setToolPageSize}
            onExportCsv={() => {
              const url = buildToolAnalyticsExportCsvUrl({
                scopeType: scopeId ? scopeType : undefined,
                scopeId: scopeId || undefined,
                range,
                month: month || undefined,
                toolCategory: toolCategoryFilter,
                telemetrySource: toolSourceFilter,
                search: toolSearch.trim() || undefined,
                sortBy: toolSortBy,
              });
              const a = document.createElement('a');
              a.href = url;
              a.download = `agy-tools-usage-${month || range}-${new Date().toISOString().slice(0, 10)}.csv`;
              document.body.appendChild(a);
              a.click();
              a.remove();
            }}
            onOpenToolAuditLogs={() =>
              onNavigate('access', { accessTab: 'audit', auditPlane: 'tools' })
            }
          />
        ) : null
      ) : dashTab === 'simulator' ? (
        loadingEfficiency && !efficiencyData ? (
          <LoadingLedger rows={4} />
        ) : efficiencyError && !efficiencyData ? (
          <ErrorBanner message={efficiencyError} onRetry={() => void loadEfficiency()} />
        ) : efficiencyData ? (
          <WhatIfSimulatorTab
            baseline={efficiencyData.whatIfBaseline}
            scopeName={scope.scopeName}
            onApplyInBudgets={() => onNavigate('budgets', { budgetsTab: 'structure' })}
          />
        ) : null
      ) : dashTab === 'chargeback' ? (
        loadingChargeback && !chargebackData ? (
          <LoadingLedger rows={4} />
        ) : chargebackError && !chargebackData ? (
          <ErrorBanner message={chargebackError} onRetry={() => void loadChargeback()} />
        ) : chargebackData ? (
          <ChargebackFocusTab
            report={chargebackData}
            digest={digestPreview}
            range={range}
            month={month}
            source={source}
            provider={provider}
            canSendDigest={isOrgAdmin || isBuAdmin}
            canEditPolicy={canEditPolicy}
            onOpenScopePolicy={openPolicyByScope}
            onOpenSettings={() => onNavigate('gateway', { gatewayTab: 'ops' })}
          />
        ) : null
      ) : (
      <>
      {/* Band 1: 4 Executive & Manager Decision KPI Cards */}
      <section
        aria-label="Executive ROI and budget KPIs"
        className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4"
      >
        {/* KPI 1: MTD Spend vs Monthly Cap (DASH-02 / DASH-05 / 6B) */}
        <article
          className="ledger-surface flex flex-col justify-between p-5"
          data-testid="kpi-spend-pacing"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">
              {isHistoricalWindow ? 'Period spend' : 'MTD spend vs. monthly cap'}
            </span>
            {isScopeUncapped ? (
              <span
                data-testid="kpi-uncapped-badge"
                className="rounded-md bg-well px-1.5 py-0.5 font-mono-tabular text-[11px] font-medium text-mid"
              >
                Uncapped
              </span>
            ) : !isHistoricalWindow && forecast.projectedEomPct !== null ? (
              <span
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono-tabular text-[11.5px] font-semibold',
                  forecast.projectedEomPct >= 100
                    ? 'bg-status-blocked-bg text-status-blocked'
                    : forecast.projectedEomPct >= 90
                      ? 'bg-status-downgraded-bg text-status-downgraded'
                      : 'bg-positive-soft text-positive',
                )}
              >
                {Math.round(forecast.projectedEomPct)}% EOM
              </span>
            ) : null}
          </div>

          <div className="mt-2.5 flex flex-wrap items-baseline gap-2">
            <span
              data-testid="dashboard-total-usd"
              title={formatUsdSubtitle(kpiPrimarySpendUsd) ?? undefined}
              className="font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink"
            >
              {formatDisplayCurrency(kpiPrimarySpendUsd, {
                decimals: activeCurrencyCode === 'USD' ? (kpiPrimarySpendUsd < 10 ? 2 : 0) : undefined,
              })}
            </span>
            {isScopeUncapped ? (
              <span className="font-mono-tabular text-[12.5px] text-muted">
                · Uncapped
              </span>
            ) : scope.effectiveLimitUsd !== null ? (
              <span
                title={formatUsdSubtitle(scope.effectiveLimitUsd, 0) ?? undefined}
                className="font-mono-tabular text-[12.5px] text-muted"
              >
                / {formatDisplayCurrency(scope.effectiveLimitUsd, { decimals: 0 })} cap
              </span>
            ) : null}
          </div>

          <div className="mt-3 space-y-1.5">
            {isScopeUncapped ? (
              <div
                aria-label="Uncapped budget"
                className="h-2 w-full overflow-hidden rounded-full bg-well"
              />
            ) : scope.utilizationPct !== null ? (
              <BudgetBar utilizationPct={scope.utilizationPct} compact />
            ) : null}
            <p className="text-[11.5px] text-mid tabular-nums">
              {!isScopeUncapped && forecast.projectedHardStopDate ? (
                <span className="font-medium text-status-blocked">
                  Hard stop projected {forecast.projectedHardStopDate}
                </span>
              ) : !isScopeUncapped && forecast.projectedDowngradeDate ? (
                <span className="font-medium text-status-downgraded">
                  90% downgrade projected {forecast.projectedDowngradeDate}
                </span>
              ) : (
                <>
                  Est. EOM{' '}
                  <strong
                    title={formatUsdSubtitle(forecast.projectedEomUsd, 0) ?? undefined}
                    className="text-ink"
                  >
                    {formatDisplayCurrency(forecast.projectedEomUsd, { decimals: 0 })}
                  </strong>{' '}
                  · {formatDisplayCurrency(forecast.avgDailyBurnUsd)}/day
                </>
              )}
            </p>
            {isRollingWindow ? (
              <p
                data-testid="kpi-rolling-window-secondary"
                className="font-mono-tabular text-[11px] text-muted"
                title={formatUsdSubtitle(summary.totalUsd) ?? undefined}
              >
                Rolling {range.toUpperCase()} window:{' '}
                <strong className="text-ink">{formatDisplayCurrency(summary.totalUsd)}</strong>
                {formatUsdSubtitle(kpiPrimarySpendUsd)
                  ? ` · MTD ${formatUsdSubtitle(kpiPrimarySpendUsd)}`
                  : ''}
              </p>
            ) : formatUsdSubtitle(kpiPrimarySpendUsd) ? (
              <p className="font-mono-tabular text-[11px] text-muted">
                {formatUsdSubtitle(kpiPrimarySpendUsd)}
              </p>
            ) : null}
          </div>
        </article>

        {/* KPI 2: PAYG Value & Optimization ROI */}
        <article
          className="ledger-surface flex flex-col justify-between p-5"
          data-testid="kpi-payg-roi"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">PAYG ROI &amp; savings</span>
            {showSeatBenchmark && roi.paygVsSeatsSavingsPct !== null ? (
              <span
                title={`Compared against ${formatCurrency(roi.seatBenchmarkUsdPerUser, 0)}/user/mo fixed-seat benchmark (pro-rated ${(roi.periodProrationFactor * 100).toFixed(0)}% for window)`}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono-tabular text-[11.5px] font-semibold',
                  (roi.paygVsSeatsSavingsUsd ?? 0) >= 0
                    ? 'bg-positive-soft text-positive'
                    : 'bg-status-alert-bg text-status-alert',
                )}
              >
                {(roi.paygVsSeatsSavingsUsd ?? 0) >= 0 ? (
                  <TrendingDown className="size-3" strokeWidth={2} />
                ) : (
                  <TrendingUp className="size-3" strokeWidth={2} />
                )}
                {Math.abs(roi.paygVsSeatsSavingsPct).toFixed(0)}%{' '}
                {(roi.paygVsSeatsSavingsUsd ?? 0) >= 0 ? 'vs seats' : 'over seats'}
              </span>
            ) : (
              <span className="rounded-md bg-positive-soft px-1.5 py-0.5 font-mono-tabular text-[11.5px] font-semibold text-positive">
                {roi?.effectiveDiscountPct.toFixed(0) ?? 0}% eff. discount
              </span>
            )}
          </div>

          <div className="mt-2.5 flex items-baseline gap-2">
            {showSeatBenchmark && roi.paygVsSeatsSavingsUsd !== null ? (
              <>
                <span
                  title={formatUsdSubtitle(roi.paygVsSeatsSavingsUsd, 0) ?? undefined}
                  className={cn(
                    'font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em]',
                    roi.paygVsSeatsSavingsUsd >= 0 ? 'text-positive' : 'text-status-alert',
                  )}
                >
                  {roi.paygVsSeatsSavingsUsd >= 0 ? '+' : '-'}
                  {formatDisplayCurrency(Math.abs(roi.paygVsSeatsSavingsUsd), { decimals: 0 })}
                </span>
                <span className="text-[12px] text-muted">
                  vs {formatDisplayCurrency(roi.equivalentSeatCostUsd ?? 0, { decimals: 0 })} seats
                </span>
              </>
            ) : (
              <>
                <span
                  title={formatUsdSubtitle(totalOptSaved) ?? undefined}
                  className="font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-positive"
                >
                  {formatDisplayCurrency(totalOptSaved, {
                    decimals: activeCurrencyCode === 'USD' ? (totalOptSaved < 10 ? 2 : 0) : undefined,
                  })}
                </span>
                <span className="text-[12px] text-muted">guardrail savings</span>
              </>
            )}
          </div>

          <div className="mt-3 space-y-0.5 text-[11.5px] text-mid tabular-nums">
            <p>
              Cache {formatDisplayCurrency(summary.cacheSavingsUsd)} · Downgrade{' '}
              {formatDisplayCurrency(summary.downgradeSavingsUsd)}
            </p>
            {showSeatBenchmark && roi ? (
              <div className="flex items-center justify-between gap-2 text-[11px] text-muted">
                <span>
                  {roi.idleProvisionedUsersCount} idle seats @ $0 (
                  {formatDisplayCurrency(roi.idleSeatWasteAvoidedUsd ?? 0, { decimals: 0 })} avoided)
                </span>
                {isOrgAdmin ? (
                  <button
                    type="button"
                    onClick={() => onNavigate('gateway', { gatewayTab: 'ops' })}
                    className="shrink-0 font-medium text-plot hover:underline"
                  >
                    ${roi.seatBenchmarkUsdPerUser}/seat
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </article>

        {/* KPI 3: Adoption & Unit Economics */}
        <article
          className="ledger-surface flex flex-col justify-between p-5"
          data-testid="kpi-adoption"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">
              {isUserScope ? 'Engineer unit economics' : 'Adoption & cost / dev'}
            </span>
            <Users className="size-3.5 text-muted" strokeWidth={1.75} />
          </div>

          <div className="mt-2.5 flex items-baseline gap-2">
            {isUserScope ? (
              <>
                <span className="font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink">
                  {formatCurrency(summary.avgCostPerRequestUsd, 4)}
                </span>
                <span className="text-[12px] text-muted">/ request</span>
              </>
            ) : (
              <>
                <span className="font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink">
                  {formatPercent(adoption?.adoptionRatePct ?? 0)}
                </span>
                <span className="font-mono-tabular text-[12px] text-muted">
                  {adoption?.activeUsersCount ?? summary.activeUsersCount} /{' '}
                  {adoption?.provisionedUsersCount ?? summary.activeUsersCount} active
                </span>
              </>
            )}
          </div>

          <div className="mt-3 space-y-0.5 text-[11.5px] text-mid tabular-nums">
            {isUserScope ? (
              <>
                <p>
                  {summary.requestCount.toLocaleString('en-US')} reqs ·{' '}
                  {formatTokens(summary.totalTokens)} tok
                </p>
                <p className="text-[11px] text-muted">
                  {formatPercent(summary.cacheHitRatePct)} prompt cache ·{' '}
                  {data.engagement?.activeDays ?? 0} active days
                </p>
              </>
            ) : (
              <>
                <p>
                  Avg <strong className="text-ink">{formatCurrency(adoption?.avgSpendPerActiveUserUsd ?? summary.avgCostPerActiveUserUsd, 2)}</strong> / active dev
                  {adoption && adoption.medianSpendPerActiveUserUsd > 0
                    ? ` · Median ${formatCurrency(adoption.medianSpendPerActiveUserUsd, 2)}`
                    : ''}
                </p>
                <p className="text-[11px] text-muted">
                  {summary.requestCount.toLocaleString('en-US')} reqs ·{' '}
                  {formatPercent(summary.cacheHitRatePct)} cache hit
                </p>
              </>
            )}
          </div>
        </article>

        {/* KPI 4: Guardrail Risk & Approvals */}
        <article
          className="ledger-surface flex flex-col justify-between p-5"
          data-testid="kpi-guardrails"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">Guardrails &amp; approvals</span>
            <ShieldAlert className="size-3.5 text-muted" strokeWidth={1.75} />
          </div>

          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() =>
                onNavigate('budgets', { budgetsTab: 'people', statusFilter: 'blocked' })
              }
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[12px] font-semibold transition-colors tabular-nums',
                (guardrails?.blockedCount ?? 0) > 0
                  ? 'border-status-blocked-border bg-status-blocked-bg text-status-blocked'
                  : 'border-line bg-paper text-mid hover:bg-well',
              )}
            >
              <span>{guardrails?.blockedCount ?? 0}</span>
              <span className="font-medium">Blocked</span>
            </button>
            <button
              type="button"
              onClick={() =>
                onNavigate('budgets', { budgetsTab: 'people', statusFilter: 'downgraded' })
              }
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[12px] font-semibold transition-colors tabular-nums',
                (guardrails?.downgradedCount ?? 0) > 0
                  ? 'border-status-downgraded-border bg-status-downgraded-bg text-status-downgraded'
                  : 'border-line bg-paper text-mid hover:bg-well',
              )}
            >
              <span>{guardrails?.downgradedCount ?? 0}</span>
              <span className="font-medium">Downgraded</span>
            </button>
            <button
              type="button"
              onClick={() =>
                onNavigate('budgets', { budgetsTab: 'people', statusFilter: 'alert' })
              }
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[12px] font-semibold transition-colors tabular-nums',
                (guardrails?.nearCapCount ?? 0) > 0
                  ? 'border-status-alert-border bg-status-alert-bg text-status-alert'
                  : 'border-line bg-paper text-mid hover:bg-well',
              )}
            >
              <span>{guardrails?.nearCapCount ?? 0}</span>
              <span className="font-medium">Near-cap</span>
            </button>
          </div>

          <div className="mt-3 flex items-center justify-between text-[11.5px] text-mid">
            <span className="tabular-nums">
              <strong className="text-ink">{guardrails?.pendingTopupsCount ?? 0}</strong> pending
              top-up{(guardrails?.pendingTopupsCount ?? 0) === 1 ? '' : 's'}
            </span>
            <button
              type="button"
              onClick={() => onNavigate('budgets', { budgetsTab: 'approvals' })}
              className="font-medium text-plot hover:underline"
            >
              Review →
            </button>
          </div>
        </article>
      </section>

      {/* Band 2: Full-Width Unified Trend Hero + Clean MTD Runway Context (DASH-02 / DASH-05) */}
      <div className="space-y-2">
        {isRollingWindow ? (
          <div
            data-testid="dashboard-mtd-runway-strip"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-card px-4 py-2 text-[12px] text-mid"
          >
            <div className="flex flex-wrap items-center gap-2 tabular-nums">
              <span className="font-semibold text-ink">Monthly Burn-Up Runway</span>
              <span>
                MTD <strong className="font-mono-tabular text-ink">{formatDisplayCurrency(forecast.mtdSpendUsd)}</strong>
                {isScopeUncapped
                  ? ' (Uncapped)'
                  : scope.effectiveLimitUsd !== null
                    ? ` / ${formatDisplayCurrency(scope.effectiveLimitUsd, { decimals: 0 })} cap (${formatPercent(scope.utilizationPct ?? 0)})`
                    : ''}
              </span>
              <span className="text-muted">·</span>
              <span className="text-muted">
                Day {forecast.daysElapsed}/{forecast.daysInMonth} ({forecast.billingMonth}) · Chart
                below shows rolling {range.toUpperCase()} ({formatDisplayCurrency(summary.totalUsd)})
              </span>
            </div>
            <button
              type="button"
              onClick={() => setRange('mtd')}
              className="font-medium text-plot hover:underline"
            >
              Switch chart to MTD →
            </button>
          </div>
        ) : null}
        <SpendTrendHeroPanel
          dailySeries={data.dailySeries}
          previousDailySeries={previousPeriod?.dailySeries}
          previousSpendUsd={previousPeriod?.spendUsd}
          previousRequests={previousPeriod?.requestCount}
          previousCacheSavingsUsd={previousPeriod?.cacheSavingsUsd}
          effectiveBudgetUsd={isScopeUncapped || isRollingWindow ? null : scope.effectiveLimitUsd}
          subtitle={
            isScopeUncapped
              ? `${scope.scopeName} · MTD ${formatDisplayCurrency(forecast.mtdSpendUsd)} (Uncapped) · ${summary.requestCount.toLocaleString('en-US')} requests · ${formatTokens(summary.totalTokens)} tokens`
              : `${scope.scopeName} · MTD ${formatDisplayCurrency(forecast.mtdSpendUsd)} / ${formatDisplayCurrency(scope.effectiveLimitUsd ?? 0, { decimals: 0 })} cap · ${summary.requestCount.toLocaleString('en-US')} requests · ${formatTokens(summary.totalTokens)} tokens`
          }
        />
      </div>

      {/* Band 3: 3 Balanced Management Decision Tiles */}
      <section
        aria-label="Model mix, adoption concentration, and governance actions"
        className="grid grid-cols-1 gap-4 lg:grid-cols-3"
      >
        {/* Tile 1: Model & 4-Way Token Economics Mix */}
        <article className="ledger-surface flex flex-col justify-between p-6">
          <div>
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-[15.5px] font-semibold text-ink">Model &amp; token mix</h2>
              <span className="rounded-md bg-well px-2 py-0.5 font-mono-tabular text-[11.5px] font-medium text-mid">
                {summary.frontierSharePct.toFixed(0)}% frontier
              </span>
            </div>

            {/* 4-Way Cost Bar */}
            <div className="mt-4 flex h-5 gap-1">
              {summary.totalUsd > 0 ? (
                mixSegments
                  .filter((s) => s.share > 0)
                  .map((s) => (
                    <span
                      key={s.label}
                      title={`${s.label}: ${formatCurrency(s.usd, 4)} (${s.share.toFixed(1)}%)`}
                      className={cn('rounded-md hatch', s.fill)}
                      style={{ flexGrow: Math.max(s.share, 3) }}
                    />
                  ))
              ) : (
                <span className="flex-1 rounded-md bg-well" />
              )}
            </div>

            <div className="mt-2.5 grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11.5px]">
              {mixSegments.map((s) => (
                <div
                  key={s.label}
                  className="flex min-w-0 items-center justify-between gap-2"
                >
                  <span className="flex min-w-0 items-center gap-1.5 text-mid">
                    <span className={cn('size-2 shrink-0 rounded-[2px]', s.fill)} />
                    <span className="truncate whitespace-nowrap" title={s.label}>
                      {s.label}
                    </span>
                  </span>
                  <span className="shrink-0 text-right font-mono-tabular tabular-nums text-ink">
                    {formatCurrency(s.usd, 2)}
                  </span>
                </div>
              ))}
            </div>

            {/* Top 4 Models */}
            <div className="mt-4 border-t border-line pt-3.5">
              {data.byModel.length === 0 ? (
                <p className="py-3 text-center text-[12.5px] text-muted">
                  No model usage in selected period
                </p>
              ) : (
                <ul className="space-y-2">
                  {data.byModel.slice(0, 4).map((m) => (
                    <li key={m.modelId} className="flex items-center justify-between gap-2 text-[12.5px]">
                      <span className="flex min-w-0 items-center gap-2">
                        <ModelVendorIcon provider={m.provider} size={15} />
                        <span className="truncate font-medium text-ink">{m.displayName}</span>
                      </span>
                      <span className="shrink-0 font-mono-tabular text-mid">
                        {formatCurrency(m.totalUsd, 2)}{' '}
                        <span className="text-[11px] text-muted">({m.sharePct.toFixed(0)}%)</span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          <div className="mt-4 flex items-center justify-between border-t border-line pt-3 text-[12px] text-mid">
            <span>{data.byModel.length} active model{data.byModel.length === 1 ? '' : 's'}</span>
            <button
              type="button"
              onClick={() => setBreakdownTab('model')}
              className="font-medium text-plot hover:underline"
            >
              Full breakdown ↓
            </button>
          </div>
        </article>

        {/* Tile 2: Adoption Funnel / Spend Distribution Concentration */}
        <div className="flex flex-col">
          {isUserScope ? (
            <article className="ledger-surface flex h-full flex-col justify-between p-6">
              <div>
                <h2 className="text-[15.5px] font-semibold text-ink">Client surfaces</h2>
                <p className="mt-1 text-[12px] text-muted">
                  IDE &amp; CLI breakdown for {scope.scopeName}
                </p>
                <div className="mt-4 space-y-3">
                  {data.bySurface.length === 0 ? (
                    <p className="py-8 text-center text-[12.5px] text-muted">No surface activity</p>
                  ) : (
                    data.bySurface.slice(0, 5).map((s, idx) => (
                      <div key={s.clientSurface} className="space-y-1">
                        <div className="flex items-baseline justify-between text-[12.5px]">
                          <span className="font-medium text-ink">{s.clientSurface}</span>
                          <span className="font-mono-tabular text-mid">
                            {formatCurrency(s.totalUsd, 2)} · {s.sharePct.toFixed(0)}%
                          </span>
                        </div>
                        <div className="h-2 w-full overflow-hidden rounded-full bg-well">
                          <div
                            style={{ width: `${Math.min(100, Math.max(s.sharePct > 0 ? 4 : 0, s.sharePct))}%` }}
                            className={cn(
                              'h-full rounded-full hatch',
                              idx === 0 ? 'bg-blue-5' : idx === 1 ? 'bg-blue-4' : 'bg-blue-3',
                            )}
                          />
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
              <p className="mt-4 border-t border-line pt-3 text-[12px] text-muted">
                {formatTokens(summary.avgTokensPerRequest)} avg tokens / request
              </p>
            </article>
          ) : (
            <div className="relative h-full">
              <div className="absolute top-5 right-5 z-10 inline-flex rounded-lg bg-well p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setAdoptionTab('funnel')}
                  className={cn(
                    'rounded-md px-2 py-0.5 font-medium transition-colors',
                    adoptionTab === 'funnel' ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
                  )}
                >
                  Funnel
                </button>
                <button
                  type="button"
                  onClick={() => setAdoptionTab('distribution')}
                  className={cn(
                    'rounded-md px-2 py-0.5 font-medium transition-colors',
                    adoptionTab === 'distribution'
                      ? 'bg-card text-ink shadow-xs'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  Tiers
                </button>
              </div>
              {adoptionTab === 'funnel' ? (
                <AdoptionFunnelTile
                  stages={
                    adoption?.funnel ?? [
                      { id: 'provisioned', label: 'Provisioned', count: 0, sharePct: 100 },
                      { id: 'active', label: 'Active', count: 0, sharePct: 0 },
                      { id: 'cached', label: 'Cache-Hit', count: 0, sharePct: 0 },
                      { id: 'guardrailed', label: 'Guardrailed', count: 0, sharePct: 0 },
                    ]
                  }
                  previousActiveUsers={previousPeriod?.activeUsers}
                />
              ) : (
                <SpendDistributionTile
                  buckets={adoption?.spendDistribution ?? []}
                  medianSpendUsd={adoption?.medianSpendPerActiveUserUsd ?? 0}
                  activeUsersCount={adoption?.activeUsersCount ?? summary.activeUsersCount}
                />
              )}
            </div>
          )}
        </div>

        {/* Tile 3: Actionable Governance Queue (Approvals + Alerts + Billing Health) */}
        <article
          className="ledger-surface flex flex-col justify-between p-6"
          data-testid="dashboard-governance-card"
        >
          <div>
            <div className="flex items-center justify-between gap-2">
              <div
                role="tablist"
                aria-label="Governance queue"
                className="inline-flex rounded-lg bg-well p-0.5 text-[12px]"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={governanceTab === 'approvals'}
                  onClick={() => setGovernanceTab('approvals')}
                  className={cn(
                    'rounded-md px-2.5 py-0.5 font-medium transition-colors',
                    governanceTab === 'approvals'
                      ? 'bg-card text-ink shadow-xs'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  Approvals ({pendingTopups.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={governanceTab === 'alerts'}
                  onClick={() => setGovernanceTab('alerts')}
                  className={cn(
                    'rounded-md px-2.5 py-0.5 font-medium transition-colors',
                    governanceTab === 'alerts'
                      ? 'bg-card text-ink shadow-xs'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  Alerts ({recentAlerts.filter((a) => !a.acknowledged).length})
                </button>
              </div>

              <button
                type="button"
                onClick={() =>
                  governanceTab === 'approvals'
                    ? onNavigate('budgets', { budgetsTab: 'approvals' })
                    : onNavigate('access', { accessTab: 'audit', auditPlane: 'alerts' })
                }
                className="text-[12px] font-medium text-plot hover:underline"
              >
                View all
              </button>
            </div>

            {governanceTab === 'approvals' ? (
              pendingTopups.length === 0 ? (
                <div className="py-10 text-center">
                  <p className="text-[13px] font-medium text-ink">Queue clear</p>
                  <p className="mt-1 text-[12px] text-muted">
                    No pending budget top-up requests in this scope.
                  </p>
                </div>
              ) : (
                <div className="mt-4 divide-y divide-line">
                  {pendingTopups.slice(0, 3).map((req) => (
                    <div key={req.requestId} className="py-2.5 first:pt-0 last:pb-0">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate text-[13px] font-semibold text-ink">
                            {req.scopeName}
                          </p>
                          <p className="truncate text-[11.5px] text-muted">
                            {req.requesterName} · {formatScopeLabel(req.scopeType)}
                          </p>
                        </div>
                        <span className="shrink-0 font-mono-tabular text-[12.5px] font-semibold text-plot">
                          +{formatCurrency(req.requestedUsd, 0)} · {req.durationDays}d
                        </span>
                      </div>
                      {req.canDecide ? (
                        <div className="mt-2 flex items-center gap-2">
                          <button
                            type="button"
                            disabled={decidingId === req.requestId}
                            onClick={() => void handleQuickDecision(req.requestId, 'approved')}
                            className="ledger-btn-primary flex-1 py-1 text-[11.5px]"
                          >
                            <Check className="size-3.5" strokeWidth={2} />
                            Approve
                          </button>
                          <button
                            type="button"
                            disabled={decidingId === req.requestId}
                            onClick={() => void handleQuickDecision(req.requestId, 'rejected')}
                            className="ledger-btn-secondary py-1 text-[11.5px]"
                          >
                            <X className="size-3.5" strokeWidth={2} />
                            Reject
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )
            ) : recentAlerts.length === 0 ? (
              <div className="py-10 text-center">
                <p className="text-[13px] font-medium text-ink">No recent alerts</p>
                <p className="mt-1 text-[12px] text-muted">
                  All scopes are pacing within threshold rules.
                </p>
              </div>
            ) : (
              <ul className="mt-4 divide-y divide-line">
                {recentAlerts.slice(0, 4).map((alert) => (
                  <li key={alert.alertId} className="py-2 first:pt-0 last:pb-0 text-[12px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-ink">{alert.scopeName}</span>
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
                    <div className="mt-1 flex items-center justify-between text-[11px] text-muted">
                      <span className="font-mono-tabular">
                        ≥{alert.thresholdPct}% · {formatDateTime(alert.eventTs)}
                      </span>
                      {!alert.acknowledged ? (
                        <button
                          type="button"
                          disabled={ackingAlertId === alert.alertId}
                          onClick={() => void handleQuickAckAlert(alert.alertId)}
                          className="font-medium text-plot hover:underline"
                        >
                          Ack
                        </button>
                      ) : (
                        <span>Acked</span>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Compact Cloud Billing Reconciliation Status Footer */}
          {reconciliation ? (
            <div className="mt-4 flex items-center justify-between gap-2 border-t border-line pt-3 text-[12px]">
              <span className="text-mid">Cloud Billing</span>
              {reconciliation.status === 'NOT_CONFIGURED' ? (
                <button
                  type="button"
                  onClick={() => onNavigate('gateway', { gatewayTab: 'ops' })}
                  className="font-medium text-plot hover:underline"
                >
                  Link export →
                </button>
              ) : (
                <div className="flex items-center gap-2">
                  {reconciliation.driftPctSigned !== null ? (
                    <span className="font-mono-tabular text-[11.5px] text-mid">
                      {reconciliation.driftPctSigned >= 0 ? '+' : ''}
                      {reconciliation.driftPctSigned.toFixed(2)}%
                    </span>
                  ) : null}
                  <ReconciliationStatusTag status={reconciliation.status} />
                </div>
              )}
            </div>
          ) : null}
        </article>
      </section>

      {/* Band 4: Unified Drill-Down Breakdown (Org -> BU -> Team -> User | Models | Daily Ledger) */}
      <section className="ledger-surface overflow-hidden" data-testid="dashboard-breakdown-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-6 py-4">
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
            <div
              role="tablist"
              aria-label="Breakdown view"
              className="inline-flex max-w-full overflow-x-auto no-scrollbar rounded-lg bg-well p-0.5 text-[12.5px]"
            >
              <button
                type="button"
                role="tab"
                aria-selected={breakdownTab === 'scope'}
                onClick={() => setBreakdownTab('scope')}
                className={cn(
                  'shrink-0 whitespace-nowrap rounded-md px-3 py-1 font-medium transition-colors',
                  breakdownTab === 'scope'
                    ? 'bg-card text-ink shadow-xs'
                    : 'text-mid hover:text-ink',
                )}
              >
                {childHeaderLabel} ({pagination.total.toLocaleString('en-US')})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={breakdownTab === 'model'}
                onClick={() => setBreakdownTab('model')}
                className={cn(
                  'shrink-0 whitespace-nowrap rounded-md px-3 py-1 font-medium transition-colors',
                  breakdownTab === 'model'
                    ? 'bg-card text-ink shadow-xs'
                    : 'text-mid hover:text-ink',
                )}
              >
                Models ({data.byModel.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={breakdownTab === 'daily'}
                onClick={() => setBreakdownTab('daily')}
                className={cn(
                  'shrink-0 whitespace-nowrap rounded-md px-3 py-1 font-medium transition-colors',
                  breakdownTab === 'daily'
                    ? 'bg-card text-ink shadow-xs'
                    : 'text-mid hover:text-ink',
                )}
              >
                Daily ledger ({data.dailySeries.length})
              </button>
            </div>
          </div>

          {breakdownTab === 'scope' ? (
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted"
                  strokeWidth={1.75}
                />
                <input
                  type="text"
                  aria-label={`Filter ${childHeaderLabel.toLowerCase()}`}
                  value={childSearch}
                  onChange={(e) => setChildSearch(e.target.value)}
                  placeholder={`Filter ${childHeaderLabel.toLowerCase()}…`}
                  className="h-8 w-52 rounded-lg border border-line bg-paper pr-3 pl-8 text-[12.5px] text-ink placeholder:text-muted focus:border-plot focus:bg-card focus:outline-none"
                />
              </div>

              <select
                aria-label="Sort breakdown"
                value={childSort}
                onChange={(e) => {
                  setChildSort(e.target.value as ChildSort);
                  setChildPage(1);
                }}
                className="h-8 rounded-lg border border-line bg-card px-2.5 text-[12.5px] text-ink focus:border-plot focus:outline-none"
              >
                <option value="spend_desc">Highest spend</option>
                <option value="tokens_desc">Most tokens</option>
                <option value="requests_desc">Most requests</option>
                <option value="name_asc">Name A–Z</option>
              </select>
            </div>
          ) : null}
        </div>

        {breakdownTab === 'scope' ? (
          data.byChildScope.length === 0 ? (
            <EmptyState
              title="No matching records"
              description="Adjust the scope, search filter, or timeframe."
            />
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[980px] border-collapse text-left text-[12.5px]">
                  <thead>
                    <tr>
                      <th className="ledger-th">{childHeaderLabel}</th>
                      {showAdoptionColumns ? (
                        <th className="ledger-th text-right">Adoption</th>
                      ) : (
                        <th className="ledger-th text-right">Requests</th>
                      )}
                      <th className="ledger-th text-right">Spend</th>
                      <th className="ledger-th w-44">Budget &amp; pacing</th>
                      <th className="ledger-th text-right">Cache &amp; savings</th>
                      {showAdoptionColumns && showSeatBenchmark ? (
                        <th className="ledger-th text-right">PAYG vs seats</th>
                      ) : (
                        <th className="ledger-th text-right">Tokens</th>
                      )}
                      {canEditPolicy && data.childScopeType !== 'surface' ? (
                        <th className="ledger-th text-right">Actions</th>
                      ) : null}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {data.byChildScope.map((row) => {
                      const clickable = row.scopeType !== 'surface';
                      const rowOptSaved = row.cacheSavingsUsd + row.downgradeSavingsUsd;
                      return (
                        <tr
                          key={row.scopeId}
                          data-testid={`dashboard-child-row-${row.scopeId}`}
                          onClick={() => clickable && handleDrillRow(row)}
                          className={cn(
                            'transition-colors hover:bg-surface-hover',
                            clickable && 'cursor-pointer',
                          )}
                        >
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-1.5">
                              <span className="font-medium text-ink">{row.scopeName}</span>
                              {clickable ? (
                                <ChevronRight className="size-3.5 text-muted" strokeWidth={1.75} />
                              ) : null}
                            </div>
                            {row.subtitle ? (
                              <p className="truncate font-mono-tabular text-[11px] text-muted">
                                {row.subtitle}
                                {row.costCenter ? ` · ${row.costCenter}` : ''}
                              </p>
                            ) : null}
                          </td>

                          {showAdoptionColumns ? (
                            <td className="px-4 py-3 text-right font-mono-tabular">
                              <div className="font-medium text-ink">
                                {formatPercent(row.adoptionRatePct ?? 0)}
                              </div>
                              <div className="text-[11px] text-muted">
                                {row.activeUsersCount ?? 0} / {row.provisionedUsersCount ?? 0} active
                              </div>
                            </td>
                          ) : (
                            <td className="px-4 py-3 text-right font-mono-tabular text-mid">
                              <div>{row.requestCount.toLocaleString('en-US')}</div>
                              <div className="text-[11px] text-muted">
                                {formatCurrency(row.avgCostPerRequestUsd, 4)}/req
                              </div>
                            </td>
                          )}

                          <td className="px-4 py-3 text-right font-mono-tabular">
                            <div
                              title={formatUsdSubtitle(row.totalUsd) ?? undefined}
                              className="font-semibold text-ink"
                            >
                              {formatDisplayCurrency(row.totalUsd, {
                                decimals:
                                  activeCurrencyCode === 'USD'
                                    ? row.totalUsd < 10
                                      ? 3
                                      : 2
                                    : undefined,
                              })}
                            </div>
                            {showAdoptionColumns && row.avgSpendPerActiveUserUsd !== undefined ? (
                              <div className="text-[11px] text-muted">
                                {formatDisplayCurrency(row.avgSpendPerActiveUserUsd)} / active
                              </div>
                            ) : (
                              <div className="text-[11px] text-muted">
                                {formatTokens(row.totalTokens)} tok
                              </div>
                            )}
                          </td>

                          <td className="px-4 py-3">
                            {row.monthlyUncapped ? (
                              <div className="space-y-1">
                                <div className="flex justify-between font-mono-tabular text-[11px]">
                                  <span className="font-medium text-mid">Uncapped</span>
                                  <span className="text-muted">No cap</span>
                                </div>
                                <div
                                  aria-label="Uncapped monthly budget"
                                  className="h-2 w-full rounded-full bg-well"
                                />
                              </div>
                            ) : row.effectiveLimitUsd !== null && row.utilizationPct !== null ? (
                              <div className="space-y-1">
                                <div className="flex justify-between font-mono-tabular text-[11px]">
                                  <span
                                    title={formatUsdSubtitle(row.effectiveLimitUsd, 0) ?? undefined}
                                    className="text-muted"
                                  >
                                    Cap {formatDisplayCurrency(row.effectiveLimitUsd, { decimals: 0 })}
                                  </span>
                                  <span className="font-medium text-ink">
                                    {formatPercent(row.utilizationPct)}
                                  </span>
                                </div>
                                <BudgetBar utilizationPct={row.utilizationPct} compact />
                              </div>
                            ) : (
                              <span className="text-muted">—</span>
                            )}
                          </td>

                          <td className="px-4 py-3 text-right font-mono-tabular">
                            <div className="text-positive">
                              +{formatCurrency(rowOptSaved, rowOptSaved < 1 ? 3 : 2)}
                            </div>
                            <div className="text-[11px] text-muted">
                              {row.cacheHitRatePct.toFixed(0)}% cache
                            </div>
                          </td>

                          {showAdoptionColumns && showSeatBenchmark ? (
                            <td className="px-4 py-3 text-right font-mono-tabular">
                              {row.paygVsSeatsSavingsUsd !== null &&
                              row.paygVsSeatsSavingsUsd !== undefined ? (
                                <span
                                  className={cn(
                                    'font-semibold',
                                    row.paygVsSeatsSavingsUsd >= 0
                                      ? 'text-positive'
                                      : 'text-status-alert',
                                  )}
                                >
                                  {row.paygVsSeatsSavingsUsd >= 0 ? '+' : '-'}
                                  {formatCurrency(Math.abs(row.paygVsSeatsSavingsUsd), 0)}
                                </span>
                              ) : (
                                <span className="text-muted">—</span>
                              )}
                            </td>
                          ) : (
                            <td className="px-4 py-3 text-right font-mono-tabular text-mid">
                              <div>{formatTokens(row.totalTokens)}</div>
                              <div className="text-[11px] text-muted">
                                {formatTokens(row.outputTokens + row.thinkingTokens)} out
                              </div>
                            </td>
                          )}

                          {canEditPolicy && data.childScopeType !== 'surface' ? (
                            <td
                              className="px-4 py-3 text-right"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                onClick={() => handleOpenRowPolicy(row)}
                                className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2 py-1 text-[11.5px] font-medium text-mid transition-colors hover:bg-well hover:text-ink"
                              >
                                <SlidersHorizontal className="size-3" strokeWidth={1.75} />
                                Cap
                              </button>
                            </td>
                          ) : null}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {pagination.total > pagination.pageSize || pagination.page > 1 ? (
                <PaginationBar
                  page={pagination.page}
                  pageSize={pagination.pageSize}
                  total={pagination.total}
                  totalPages={pagination.totalPages}
                  itemLabel={childHeaderLabel.toLowerCase()}
                  onPageChange={setChildPage}
                  onPageSizeChange={(sz) => {
                    setChildPageSize(sz);
                    setChildPage(1);
                  }}
                />
              ) : null}
            </>
          )
        ) : breakdownTab === 'model' ? (
          <div className="p-4">
            <ExpandableModelAttributionList models={data.byModel} />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] border-collapse text-left text-[12.5px]">
              <thead>
                <tr>
                  <th className="ledger-th">Date</th>
                  <th className="ledger-th">Top model</th>
                  <th className="ledger-th text-right">Requests</th>
                  <th className="ledger-th text-right">Tokens</th>
                  <th className="ledger-th text-right">Cache hit</th>
                  <th className="ledger-th text-right">Spend</th>
                  <th className="ledger-th text-right">Day Δ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {(data.dailyLedger ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-8 text-center text-muted">
                      No daily telemetry in selected range
                    </td>
                  </tr>
                ) : (
                  [...(data.dailyLedger ?? [])].reverse().map((row) => (
                    <tr key={row.date} className="hover:bg-surface-hover">
                      <td className="px-4 py-2.5 font-mono-tabular font-medium text-ink">
                        {formatShortDate(row.date)}
                      </td>
                      <td className="px-4 py-2.5 text-mid">
                        {row.topModelName ?? '—'}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono-tabular text-mid">
                        {row.requests.toLocaleString('en-US')}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono-tabular text-ink">
                        {formatTokens(row.tokens)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono-tabular text-positive">
                        {row.cacheHitRatePct.toFixed(0)}%
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono-tabular font-semibold text-ink">
                        {formatCurrency(row.costUsd, 3)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono-tabular text-[11.5px]">
                        {row.deltaPct === null ? (
                          <span className="text-muted">—</span>
                        ) : (
                          <span className={row.deltaPct > 0 ? 'text-mid' : 'text-positive'}>
                            {row.deltaPct > 0 ? '+' : ''}
                            {row.deltaPct.toFixed(0)}%
                          </span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Band 4B: Server-Paginated Top Spenders Leaderboard (Workstream 6B) */}
      <section className="ledger-surface overflow-hidden" data-testid="dashboard-top-spenders-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-6 py-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[15.5px] font-semibold tracking-[-0.015em] text-ink">
                Top Spenders
              </h2>
              {topSpenders ? (
                <span className="rounded-md bg-well px-2 py-0.5 font-mono-tabular text-[11px] font-medium text-mid">
                  {topSpenders.summary.activeUsersCount.toLocaleString('en-US')} active ·{' '}
                  {topSpenders.total.toLocaleString('en-US')} total
                </span>
              ) : null}
            </div>
            <p className="mt-0.5 text-[12px] text-muted">
              Server-paginated engineer leaderboard across {scope.scopeName} ({month || range.toUpperCase()}). Click any engineer to drill into personal usage.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted"
                strokeWidth={1.75}
              />
              <input
                type="search"
                id="top-spenders-search"
                data-testid="top-spenders-search"
                aria-label="Search top spenders by engineer, team, or cost center"
                value={topSpendersSearch}
                onChange={(e) => setTopSpendersSearch(e.target.value)}
                placeholder="Search engineer, team, cost center…"
                className="h-8 w-56 rounded-lg border border-line bg-paper pr-3 pl-8 text-[12.5px] text-ink placeholder:text-muted focus:border-plot focus:bg-card focus:outline-none"
              />
            </div>

            <select
              aria-label="Sort top spenders"
              id="top-spenders-sort"
              value={topSpendersSort}
              onChange={(e) => {
                setTopSpendersSort(e.target.value as TopSpendersSort);
                setTopSpendersPage(1);
              }}
              className="h-8 rounded-lg border border-line bg-card px-2.5 text-[12.5px] text-ink focus:border-plot focus:outline-none"
            >
              <option value="spend_desc">Highest spend</option>
              <option value="utilization_desc">Highest utilization</option>
              <option value="tokens_desc">Most tokens</option>
              <option value="requests_desc">Most requests</option>
              <option value="name_asc">Name A–Z</option>
            </select>

            <button
              type="button"
              id="btn-export-top-spenders-csv"
              data-testid="btn-export-top-spenders-csv"
              disabled={exportingTopSpendersCsv}
              onClick={() => void handleExportTopSpendersCsv()}
              className="ledger-btn-secondary h-8 text-[12px]"
            >
              <DownloadIcon size={13} />
              {exportingTopSpendersCsv ? 'Exporting…' : 'Export CSV'}
            </button>
          </div>
        </div>

        {topSpendersError ? (
          <div className="p-4">
            <ErrorBanner message={topSpendersError} onRetry={() => void loadTopSpenders()} />
          </div>
        ) : loadingTopSpenders && !topSpenders ? (
          <div className="p-4">
            <LoadingLedger rows={4} />
          </div>
        ) : !topSpenders || topSpenders.items.length === 0 ? (
          <EmptyState
            title="No matching engineers"
            description="Adjust the search query, scope, or timeframe to view top spenders."
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[960px] border-collapse text-left text-[12.5px]">
                <thead>
                  <tr>
                    <th className="ledger-th w-12 text-right">#</th>
                    <th className="ledger-th">Engineer</th>
                    <th className="ledger-th">Team &amp; Cost Center</th>
                    <th className="ledger-th text-right">
                      {isRollingWindow ? `${range.toUpperCase()} Spend` : 'Spend'}
                    </th>
                    <th className="ledger-th w-48">Monthly Utilization</th>
                    <th className="ledger-th">Top Model &amp; Cache</th>
                    <th className="ledger-th text-right">Tokens / Reqs</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {topSpenders.items.map((row) => (
                    <tr
                      key={row.userId}
                      data-testid={`top-spender-row-${row.userId}`}
                      onClick={() => applyScope('user', row.userId, row.displayName)}
                      className="cursor-pointer transition-colors hover:bg-surface-hover"
                    >
                      <td className="px-4 py-3 text-right font-mono-tabular text-[12px] text-muted">
                        {row.rank}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-1.5">
                          <span className="font-medium text-ink">{row.displayName}</span>
                          <ChevronRight className="size-3.5 text-muted" strokeWidth={1.75} />
                        </div>
                        <p className="truncate font-mono-tabular text-[11px] text-muted">
                          {row.email}
                        </p>
                      </td>
                      <td className="px-4 py-3">
                        <div className="text-ink">{row.teamName}</div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                          <span>{row.buName}</span>
                          {row.costCenter ? (
                            <span className="rounded bg-well px-1.5 py-0.25 font-mono-tabular text-[10.5px] text-mid">
                              {row.costCenter}
                            </span>
                          ) : null}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right font-mono-tabular">
                        <div
                          title={formatUsdSubtitle(row.spendUsd) ?? undefined}
                          className="font-semibold text-ink"
                        >
                          {formatDisplayCurrency(row.spendUsd)}
                        </div>
                        {isRollingWindow ? (
                          <div className="text-[11px] text-muted">
                            MTD {formatDisplayCurrency(row.mtdSpendUsd)}
                          </div>
                        ) : formatUsdSubtitle(row.spendUsd) ? (
                          <div className="text-[11px] text-muted">
                            {formatUsdSubtitle(row.spendUsd)}
                          </div>
                        ) : null}
                      </td>
                      <td className="px-4 py-3">
                        {row.monthlyUncapped ? (
                          <div className="space-y-1">
                            <div className="flex justify-between font-mono-tabular text-[11px]">
                              <span className="font-medium text-mid">Uncapped</span>
                              <span className="text-muted">No cap</span>
                            </div>
                            <div
                              aria-label="Uncapped monthly budget"
                              className="h-2 w-full rounded-full bg-well"
                            />
                          </div>
                        ) : (
                          <div className="space-y-1">
                            <div className="flex justify-between font-mono-tabular text-[11px]">
                              <span
                                title={formatUsdSubtitle(row.effectiveLimitUsd, 0) ?? undefined}
                                className="text-muted"
                              >
                                Cap {formatDisplayCurrency(row.effectiveLimitUsd, { decimals: 0 })}
                              </span>
                              <span className="font-medium text-ink">
                                {formatPercent(row.utilizationPct)}
                              </span>
                            </div>
                            <BudgetBar
                              utilizationPct={row.utilizationPct}
                              status={row.status}
                              compact
                            />
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <div className="truncate font-mono-tabular text-[12px] text-ink">
                          {row.topModelName ?? '—'}
                        </div>
                        <div className="font-mono-tabular text-[11px] text-positive">
                          {row.cacheHitRatePct.toFixed(0)}% cache
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right font-mono-tabular text-mid">
                        <div className="text-ink">{formatTokens(row.totalTokens)}</div>
                        <div className="text-[11px] text-muted">
                          {row.requestCount.toLocaleString('en-US')} reqs
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {topSpenders.total > topSpenders.pageSize || topSpenders.page > 1 ? (
              <PaginationBar
                page={topSpenders.page}
                pageSize={topSpenders.pageSize}
                total={topSpenders.total}
                totalPages={topSpenders.totalPages}
                itemLabel="engineers"
                onPageChange={setTopSpendersPage}
                onPageSizeChange={(sz) => {
                  setTopSpendersPageSize(sz);
                  setTopSpendersPage(1);
                }}
              />
            ) : null}
          </>
        )}
      </section>

      {/* Band 5: Collapsible Deep Telemetry & AI CoE Patterns */}
      <section className="ledger-surface overflow-hidden" data-testid="dashboard-deep-telemetry">
        <button
          type="button"
          id="dashboard-deep-telemetry-toggle"
          aria-expanded={deepOpen}
          onClick={() => setDeepOpen((v) => !v)}
          className="flex w-full items-center justify-between gap-3 px-6 py-4 text-left transition-colors hover:bg-surface-hover"
        >
          <div>
            <h2 className="text-[14.5px] font-semibold text-ink">
              Deep telemetry &amp; activity patterns
            </h2>
            <p className="mt-0.5 text-[12px] text-muted">
              90-day usage heatmap, hourly demand profile ({effectiveTimezone}), generation speed,
              auth method mix, and 7-day Cloud Billing reconciliation.
            </p>
          </div>
          {deepOpen ? (
            <ChevronDown className="size-4 shrink-0 text-mid" strokeWidth={1.75} />
          ) : (
            <ChevronRight className="size-4 shrink-0 text-mid" strokeWidth={1.75} />
          )}
        </button>

        {deepOpen ? (
          <div className="space-y-4 border-t border-line bg-paper/40 p-5">
            <ActivityHeatmapPanel
              days={data.activityHeatmap}
              engagement={data.engagement}
              velocity={data.velocity}
              cacheHitRatePct={summary.cacheHitRatePct}
              authMethodBreakdown={data.authMethodBreakdown}
              timezone={effectiveTimezone}
            />

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <HourlyDemandTile
                hourlySeries={data.hourlySeries ?? []}
                timezone={effectiveTimezone}
              />
              <LiveVelocityCard velocity={data.velocity} />
            </div>

            {reconciliation && reconciliation.rows.length > 0 ? (
              <div className="ledger-surface overflow-hidden">
                <div className="flex items-center justify-between border-b border-line px-5 py-3">
                  <h3 className="text-[13.5px] font-semibold text-ink">
                    7-day GCP Cloud Billing reconciliation
                  </h3>
                  <ReconciliationStatusTag status={reconciliation.status} />
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[600px] border-collapse text-left text-[12px]">
                    <thead>
                      <tr>
                        <th className="ledger-th">Date</th>
                        <th className="ledger-th text-right">Gateway Est.</th>
                        <th className="ledger-th text-right">GCP Net Billed</th>
                        <th className="ledger-th text-right">Variance</th>
                        <th className="ledger-th text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {reconciliation.rows.map((r) => (
                        <tr key={r.usageDate}>
                          <td className="px-4 py-2 font-mono-tabular text-ink">
                            {formatShortDate(r.usageDate)}
                          </td>
                          <td className="px-4 py-2 text-right font-mono-tabular text-mid">
                            {formatCurrency(r.gatewayEstimatedUsd, 2)}
                          </td>
                          <td className="px-4 py-2 text-right font-mono-tabular text-ink">
                            {r.gcpBilledNetUsd === null ? '—' : formatCurrency(r.gcpBilledNetUsd, 2)}
                          </td>
                          <td className="px-4 py-2 text-right font-mono-tabular text-mid">
                            {r.variancePct === null
                              ? '—'
                              : `${r.variancePct >= 0 ? '+' : ''}${r.variancePct.toFixed(2)}%`}
                          </td>
                          <td className="px-4 py-2 text-right">
                            <ReconciliationStatusTag status={r.status} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </section>
      </>
      )}

      <PolicyDrawer
        target={policyTarget}
        models={models}
        orgTimezone={effectiveTimezone}
        operatorEmail={approverEmail}
        onClose={() => setPolicyTarget(null)}
        onSaved={() => {
          setPolicyTarget(null);
          void loadStructure();
          void loadDashboard(true);
        }}
      />
    </div>
  );
}
