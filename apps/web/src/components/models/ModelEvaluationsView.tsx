import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  EVAL_ABSOLUTE_MAX_BUDGET_USD,
  EVAL_DEFAULT_MAX_BUDGET_USD,
  EVAL_HARD_MAX_BUDGET_USD,
  buildDeterministicEvalVerdict,
  type EvalCase,
  type EvalRun,
  type EvalRunDetail,
  type EvalSuite,
  type EvalTrial,
  type ModelCatalogEntry,
} from '@agy/shared';
import {
  AlertTriangle,
  ArrowRight,
  ArrowRightLeft,
  CheckCircle2,
  Coins,
  FlaskConical,
  FolderKanban,
  Gauge,
  Grid2x2,
  Layers,
  Loader2,
  Play,
  Plus,
  ScrollText,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Target,
  Trash2,
  TrendingDown,
  X,
} from 'lucide-react';
import { getModels, updateOpsSettings } from '../../api/client';
import {
  cancelEvalRun,
  deleteEvalSuite,
  getEvalOverview,
  getEvalRunDetail,
  isEvalRunActive,
  stepEvalRun,
  type EvalOverviewApiResponse,
} from '../../api/evals';
import { useRouter } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import {
  formatCurrency,
  formatDateTime,
  formatLatency,
  formatProviderLabel,
  formatTierLabel,
  formatTokens,
  pluralize,
} from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { Legend, SplitBar } from '../ui/Bars';
import { Card, Grid, Outlook } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { CountUp } from '../ui/CountUp';
import { DonutList } from '../ui/DonutList';
import { EmptyArt } from '../ui/EmptyArt';
import { VendorMark } from '../ui/Face';
import { FilterBar, FilterSelect, SearchBox } from '../ui/FilterBar';
import { Segmented } from '../ui/KpiTabs';
import { LoadError, Skeleton } from '../ui/Page';
import { Popover } from '../ui/Popover';
import { SearchableSelect } from '../ui/SearchableSelect';
import { Table, Th } from '../ui/Table';
import {
  ColumnChart,
  MatrixHeatmap,
  PercentileBandChart,
  QuadrantScatterChart,
  type MatrixCell,
  type QuadrantScatterPoint,
} from '../viz';
import { EvalRunLauncherDrawer } from './EvalRunLauncherDrawer';
import { EvalTrialAuditDrawer } from './EvalTrialAuditDrawer';

export interface ModelEvaluationsViewProps {
  launcherOpen?: boolean;
  onLauncherOpenChange?: (open: boolean) => void;
  /** Optional preloaded overview for SSR / unit tests. */
  initialOverview?: EvalOverviewApiResponse | null;
  /** Optional preloaded active run detail for SSR / unit tests. */
  initialRunDetail?: EvalRunDetail | null;
  /** Optional preloaded catalog models for SSR / unit tests. */
  initialModels?: readonly ModelCatalogEntry[];
}

type ComparisonChartTab = 'hallucinations' | 'cost' | 'latency';
type LeaderboardSortKey = 'value' | 'hallucination' | 'pass_rate' | 'fastest';

function fmtUsdFine(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return '—';
  if (usd === 0) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return formatCurrency(usd, 2);
}

function fmtPct(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

function fmtCi(ci: readonly [number, number]): string {
  return `${Math.round(ci[0] * 100)}–${Math.round(ci[1] * 100)}%`;
}

function sourceTagForCase(c: EvalCase, suiteSourceMode?: EvalSuite['sourceMode']): string {
  if (c.category === 'log_replay' || suiteSourceMode === 'logs_soc') return 'Log replay';
  if (c.category === 'telemetry_task' || suiteSourceMode === 'logs_telemetry') {
    return 'Telemetry task';
  }
  return 'Scratch';
}

function runStatusLabel(status: EvalRun['status']): { label: string; tone: 'good' | 'blue' | 'warn' | 'bad' | 'plain' } {
  switch (status) {
    case 'completed':
      return { label: 'Completed', tone: 'good' };
    case 'running':
      return { label: 'Running', tone: 'blue' };
    case 'judging':
      return { label: 'Judging', tone: 'blue' };
    case 'queued':
      return { label: 'Queued', tone: 'warn' };
    case 'canceled':
      return { label: 'Canceled', tone: 'plain' };
    case 'failed':
      return { label: 'Failed', tone: 'bad' };
  }
}

/**
 * Chart-First Preline v5 Pro Model Evaluation & Comparison dashboard:
 * Executive verdict with 1-click Routing & Scenario Planner handoffs, Hero KPI strip,
 * Cost vs. Coding Quality quadrant scatter, Hallucinations/True Cost/Latency switcher,
 * clickable Model × Task matrix opening EvalTrialAuditDrawer, Failure causes donut, and Leaderboard.
 */
export function ModelEvaluationsView({
  launcherOpen = false,
  onLauncherOpenChange,
  initialOverview = null,
  initialRunDetail = null,
  initialModels,
}: ModelEvaluationsViewProps) {
  const { route, navigate } = useRouter();
  const { can } = useSession();
  const { pushToast } = useToast();

  const canRun = can.canRunModelEvaluations;
  const canManageRouting = can.canManageModelsAndVault;
  const canEditBudgetCaps = can.canManageSettingsAndGuardrails;

  const [overview, setOverview] = useState<EvalOverviewApiResponse | null>(initialOverview);
  const [runDetail, setRunDetail] = useState<EvalRunDetail | null>(
    initialRunDetail ?? initialOverview?.latestRunDetail ?? null,
  );
  const [catalogModels, setCatalogModels] = useState<readonly ModelCatalogEntry[]>(
    initialModels ?? [],
  );
  const [loading, setLoading] = useState<boolean>(initialOverview === null);
  const [loadingRun, setLoadingRun] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  // Interactive cross-highlight & switcher state
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [comparisonTab, setComparisonTab] = useState<ComparisonChartTab>('hallucinations');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<LeaderboardSortKey>('value');

  // Drawers & popovers
  const [localLauncherOpen, setLocalLauncherOpen] = useState(false);
  const [launcherSource, setLauncherSource] = useState<'logs' | 'scratch'>('scratch');
  const [launcherSuiteId, setLauncherSuiteId] = useState<string | null>(null);
  const [suitesDrawerOpen, setSuitesDrawerOpen] = useState(false);
  const [auditSelection, setAuditSelection] = useState<{
    trial: EvalTrial;
    evalCase: EvalCase | null;
  } | null>(null);

  // Inline Eval Spend Cap popover (org_admin)
  const capBtnRef = useRef<HTMLButtonElement>(null);
  const [capPopoverOpen, setCapPopoverOpen] = useState(false);
  const [capDefaultInput, setCapDefaultInput] = useState<string>(() =>
    String(initialOverview?.evalDefaultMaxBudgetUsd ?? EVAL_DEFAULT_MAX_BUDGET_USD),
  );
  const [capHardInput, setCapHardInput] = useState<string>(() =>
    String(initialOverview?.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD),
  );
  const [savingCaps, setSavingCaps] = useState(false);

  // Resume / cancel live run right from view header
  const [resuming, setResuming] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const resumeAbortRef = useRef<AbortController | null>(null);

  const isLauncherOpen = launcherOpen || localLauncherOpen;
  const setLauncher = useCallback(
    (next: boolean, opts?: { source?: 'logs' | 'scratch'; suiteId?: string | null }) => {
      if (opts?.source) setLauncherSource(opts.source);
      if (opts && 'suiteId' in opts) setLauncherSuiteId(opts.suiteId ?? null);
      if (onLauncherOpenChange) onLauncherOpenChange(next);
      setLocalLauncherOpen(next);
    },
    [onLauncherOpenChange],
  );

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ov, modelsRes] = await Promise.all([
        getEvalOverview(),
        getModels().catch(() => [] as ModelCatalogEntry[]),
      ]);
      setOverview(ov);
      setCatalogModels(modelsRes);
      setCapDefaultInput(String(ov.evalDefaultMaxBudgetUsd ?? EVAL_DEFAULT_MAX_BUDGET_USD));
      setCapHardInput(String(ov.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD));

      const requestedRunId = route?.params.evalRun?.trim();
      if (requestedRunId && requestedRunId !== ov.latestRunDetail?.runId) {
        try {
          const detail = await getEvalRunDetail(requestedRunId);
          setRunDetail(detail);
        } catch {
          setRunDetail(ov.latestRunDetail);
        }
      } else {
        setRunDetail(ov.latestRunDetail);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Please try again.');
    } finally {
      setLoading(false);
    }
  }, [route?.params.evalRun]);

  useEffect(() => {
    if (initialOverview !== null) return;
    void loadOverview();
  }, [initialOverview, loadOverview]);

  useEffect(() => () => resumeAbortRef.current?.abort(), []);

  async function handleSelectRun(runId: string) {
    if (!runId || runId === runDetail?.runId) return;
    setLoadingRun(true);
    setSelectedModelId(null);
    try {
      const detail = await getEvalRunDetail(runId);
      setRunDetail(detail);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not load evaluation run',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setLoadingRun(false);
    }
  }

  async function handleResumeActiveRun() {
    if (!runDetail || !isEvalRunActive(runDetail.status)) return;
    setResuming(true);
    const controller = new AbortController();
    resumeAbortRef.current = controller;
    try {
      let current = runDetail;
      let loops = 0;
      while (isEvalRunActive(current.status) && !controller.signal.aborted && loops < 120) {
        loops += 1;
        const stepRes = await stepEvalRun(
          current.runId,
          { maxTrialsPerStep: 2 },
          controller.signal,
        );
        current = stepRes.detail ?? (await getEvalRunDetail(current.runId, controller.signal));
        setRunDetail(current);
        if (stepRes.done || !isEvalRunActive(current.status)) break;
      }
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              recentRuns: prev.recentRuns.map((r) => (r.runId === current.runId ? current : r)),
              latestRunDetail:
                prev.latestRunDetail?.runId === current.runId ? current : prev.latestRunDetail,
            }
          : prev,
      );
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        pushToast({
          variant: 'error',
          title: 'Could not advance evaluation run',
          description: err instanceof Error ? err.message : 'Please try again.',
        });
      }
    } finally {
      setResuming(false);
    }
  }

  async function handleCancelActiveRun() {
    if (!runDetail) return;
    resumeAbortRef.current?.abort();
    setCanceling(true);
    try {
      await cancelEvalRun(runDetail.runId, 'Canceled from evaluation dashboard');
      const updated = await getEvalRunDetail(runDetail.runId);
      setRunDetail(updated);
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              recentRuns: prev.recentRuns.map((r) => (r.runId === updated.runId ? updated : r)),
            }
          : prev,
      );
      pushToast({ variant: 'info', title: 'Evaluation run canceled' });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not cancel run',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setCanceling(false);
    }
  }

  async function handleSaveBudgetCaps() {
    const defVal = Number(capDefaultInput);
    const hardVal = Number(capHardInput);
    if (
      !Number.isFinite(defVal) ||
      !Number.isFinite(hardVal) ||
      defVal <= 0 ||
      hardVal <= 0 ||
      hardVal > EVAL_ABSOLUTE_MAX_BUDGET_USD ||
      defVal > hardVal
    ) {
      pushToast({
        variant: 'error',
        title: 'Invalid evaluation spend caps',
        description: `Default must be > $0 and no higher than the max cap (up to $${EVAL_ABSOLUTE_MAX_BUDGET_USD}).`,
      });
      return;
    }
    setSavingCaps(true);
    try {
      const updated = await updateOpsSettings({
        evalDefaultMaxBudgetUsd: defVal,
        evalHardMaxBudgetUsd: hardVal,
      });
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              evalDefaultMaxBudgetUsd: updated.evalDefaultMaxBudgetUsd ?? defVal,
              evalHardMaxBudgetUsd: updated.evalHardMaxBudgetUsd ?? hardVal,
            }
          : prev,
      );
      setCapPopoverOpen(false);
      pushToast({
        variant: 'success',
        title: 'Evaluation spend caps updated',
        description: `Default ${fmtUsdFine(defVal)} · Max cap ${fmtUsdFine(hardVal)} per run.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not update spend caps',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setSavingCaps(false);
    }
  }

  async function handleDeleteSuite(suiteId: string) {
    try {
      await deleteEvalSuite(suiteId);
      setOverview((prev) =>
        prev ? { ...prev, suites: prev.suites.filter((s) => s.suiteId !== suiteId) } : prev,
      );
      pushToast({ variant: 'success', title: 'Suite deleted' });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not delete suite',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    }
  }

  const leaderboard = useMemo(() => runDetail?.leaderboard ?? [], [runDetail]);
  const rowByModel = useMemo(
    () => new Map(leaderboard.map((r) => [r.modelId, r])),
    [leaderboard],
  );
  const verdict = useMemo(
    () =>
      runDetail
        ? runDetail.verdict ?? buildDeterministicEvalVerdict(runDetail.leaderboard)
        : null,
    [runDetail],
  );

  // Hero KPI winners
  const kpiWinners = useMemo(() => {
    const eligible = leaderboard.filter((r) => r.cleanTrialsCount > 0);
    if (eligible.length === 0) return null;
    const passing = eligible.filter((r) => r.passedCount > 0);

    const lowestCost =
      [...passing]
        .filter((r) => r.costPerSolvedTaskUsd !== null)
        .sort((a, b) => (a.costPerSolvedTaskUsd ?? Infinity) - (b.costPerSolvedTaskUsd ?? Infinity))[0] ??
      null;
    const maxSolvedCost = Math.max(
      ...passing.map((r) => r.costPerSolvedTaskUsd ?? 0),
      0,
    );
    const costSavingsVsMax =
      lowestCost?.costPerSolvedTaskUsd != null && maxSolvedCost > lowestCost.costPerSolvedTaskUsd
        ? Math.round(((maxSolvedCost - lowestCost.costPerSolvedTaskUsd) / maxSolvedCost) * 100)
        : null;

    const lowestHallucination = [...(passing.length > 0 ? passing : eligible)].sort(
      (a, b) =>
        a.hallucinationRate - b.hallucinationRate ||
        b.passRate - a.passRate ||
        b.avgCompositeScore - a.avgCompositeScore,
    )[0];

    const highestPass = [...eligible].sort(
      (a, b) =>
        b.passRate - a.passRate ||
        a.hallucinationRate - b.hallucinationRate ||
        b.avgCompositeScore - a.avgCompositeScore,
    )[0];

    const fastest =
      [...(passing.length > 0 ? passing : eligible)].sort(
        (a, b) => a.p95LatencyMs - b.p95LatencyMs || a.p50LatencyMs - b.p50LatencyMs,
      )[0] ?? null;

    return {
      lowestCost,
      costSavingsVsMax,
      lowestHallucination,
      highestPass,
      fastest,
    };
  }, [leaderboard]);

  // Quadrant scatter data: Cost/Solved Task (X) vs Pass@1 or Composite Score (Y), bubble = avg tokens
  const scatterPoints = useMemo<QuadrantScatterPoint[]>(() => {
    return leaderboard
      .filter((r) => r.cleanTrialsCount > 0)
      .map((r) => {
        const effectiveCost = r.costPerSolvedTaskUsd ?? r.avgCostPerTaskUsd;
        const avgTokens = Math.round(r.avgInputTokens + r.avgOutputTokens);
        const isBestValue = verdict?.bestValueModelId === r.modelId || verdict?.recommendedDefaultModelId === r.modelId;
        const isEscalation = verdict?.recommendedEscalationModelId === r.modelId;
        return {
          id: r.modelId,
          label: r.displayName,
          x: effectiveCost,
          y: Math.round(r.passRate * 100),
          size: Math.max(100, avgTokens),
          tone: isBestValue
            ? 'good'
            : isEscalation
              ? 'cobalt'
              : r.hallucinationRate > 0.25
                ? 'hot'
                : 'neutral',
          meta: [
            { label: 'Pass@1', value: `${fmtPct(r.passRate)} (95% CI ${fmtCi(r.passRateCi95)})` },
            { label: 'Hallucination rate', value: fmtPct(r.hallucinationRate) },
            { label: 'Composite score', value: `${r.avgCompositeScore.toFixed(1)}/100` },
            { label: 'Est. 90% cost', value: fmtUsdFine(r.costTo90PctConfidenceUsd) },
          ],
        };
      });
  }, [leaderboard, verdict]);

  // Hallucinations stacked column chart + True cost grouped column chart + Latency horizontal bands
  const shortModelLabels = useMemo(
    () =>
      leaderboard.map((r) =>
        r.displayName.length > 16 ? `${r.displayName.slice(0, 15)}…` : r.displayName,
      ),
    [leaderboard],
  );
  const fullModelTitles = useMemo(() => leaderboard.map((r) => r.displayName), [leaderboard]);

  const hallucinationSeries = useMemo(
    () => [
      {
        id: 'fabricated_package',
        label: 'Fabricated packages',
        color: 'var(--bad-fill)',
        values: leaderboard.map((r) => r.hallucinationsByCategory.fabricated_package),
      },
      {
        id: 'invented_api',
        label: 'Invented APIs',
        color: 'var(--hot-fill)',
        values: leaderboard.map((r) => r.hallucinationsByCategory.invented_api),
      },
      {
        id: 'non_existent_path',
        label: 'Bad paths',
        color: 'var(--warn-fill)',
        values: leaderboard.map((r) => r.hallucinationsByCategory.non_existent_path),
      },
      {
        id: 'contract_fabrication',
        label: 'Contract errors',
        color: 'var(--viz-3)',
        values: leaderboard.map((r) => r.hallucinationsByCategory.contract_fabrication),
      },
    ],
    [leaderboard],
  );

  const trueCostSeries = useMemo(
    () => [
      {
        id: 'avg_attempt',
        label: 'Avg cost / attempt',
        color: 'var(--viz-2)',
        values: leaderboard.map((r) => r.avgCostPerTaskUsd),
      },
      {
        id: 'per_solved',
        label: 'Cost / solved task',
        color: 'var(--viz-1)',
        values: leaderboard.map((r) => r.costPerSolvedTaskUsd ?? r.avgCostPerTaskUsd),
      },
      {
        id: 'resolve_90',
        label: 'Est. 90% resolve cost',
        color: 'var(--viz-3)',
        values: leaderboard.map(
          (r) => r.costTo90PctConfidenceUsd ?? r.costPerSolvedTaskUsd ?? r.avgCostPerTaskUsd,
        ),
      },
    ],
    [leaderboard],
  );

  const latencyItems = useMemo(
    () =>
      leaderboard.map((r) => ({
        id: r.modelId,
        label: r.displayName,
        subtitle: r.avgTtftMs !== null ? `TTFT ${formatLatency(r.avgTtftMs)}` : formatTierLabel(r.tier),
        p50: r.p50LatencyMs,
        p95: r.p95LatencyMs,
        p99: r.p99LatencyMs,
        count: r.cleanTrialsCount,
        color: selectedModelId === r.modelId ? 'var(--plot)' : 'var(--viz-1)',
      })),
    [leaderboard, selectedModelId],
  );

  // Model × Task MatrixHeatmap
  const matrixData = useMemo(() => {
    if (!runDetail) return { rows: [], cols: [], cells: [] as MatrixCell[], trialMap: new Map<string, EvalTrial>() };
    const suiteSource = runDetail.suite?.sourceMode;
    const rows = runDetail.cases.map((c) => ({
      key: c.caseId,
      label: c.title,
      subtitle: `${sourceTagForCase(c, suiteSource)} · ${c.language}`,
    }));
    const cols = leaderboard.map((m) => ({
      key: m.modelId,
      label: m.displayName,
      summary: `${fmtPct(m.passRate)}`,
    }));
    const trialMap = new Map<string, EvalTrial>();
    const cells: MatrixCell[] = [];

    for (const trial of runDetail.trials) {
      const k = `${trial.caseId}\u0000${trial.modelId}`;
      trialMap.set(k, trial);
      const score = trial.compositeScore ?? trial.deterministicScore ?? (trial.status === 'passed' ? 100 : 0);
      const mark =
        trial.status === 'passed'
          ? '✓'
          : trial.status === 'error'
            ? '!'
            : trial.status === 'skipped' || trial.status === 'pending'
              ? '—'
              : '✗';
      const halDot = trial.hallucinationCount > 0 ? ` •${trial.hallucinationCount}` : '';
      cells.push({
        rowKey: trial.caseId,
        colKey: trial.modelId,
        value: trial.status === 'pending' || trial.status === 'skipped' ? null : Math.round(score),
        display:
          trial.status === 'pending' || trial.status === 'skipped'
            ? '—'
            : `${mark} ${Math.round(score)}${halDot}`,
        meta: [
          { label: 'Status', value: trial.wasDowngraded ? 'Downgraded' : trial.status },
          {
            label: 'Tests',
            value:
              trial.testsTotal > 0 ? `${trial.testsPassed}/${trial.testsTotal} passed` : 'No harness',
          },
          {
            label: 'Hallucinations',
            value: `${trial.hallucinationCount}`,
          },
          { label: 'Cost', value: fmtUsdFine(trial.costUsd) },
          { label: 'Latency', value: formatLatency(trial.latencyMs) },
        ],
      });
    }

    return { rows, cols, cells, trialMap };
  }, [runDetail, leaderboard]);

  // Failure & hallucination root causes donut
  const failureCauses = useMemo(() => {
    const trials = runDetail?.trials ?? [];
    let fabricatedPkg = 0;
    let inventedApi = 0;
    let badPath = 0;
    let contractErr = 0;
    let compileOrTestFail = 0;
    let infraOrArmor = 0;

    for (const t of trials) {
      for (const h of t.hallucinations) {
        if (h.category === 'fabricated_package') fabricatedPkg += 1;
        else if (h.category === 'invented_api') inventedApi += 1;
        else if (h.category === 'non_existent_path') badPath += 1;
        else if (h.category === 'contract_fabrication') contractErr += 1;
      }
      if (t.status === 'failed' && t.hallucinationCount === 0) {
        compileOrTestFail += 1;
      }
      if (t.status === 'error' || t.modelArmorVerdict?.toUpperCase() === 'BLOCKED') {
        infraOrArmor += 1;
      }
    }

    const parts = [
      { id: 'fabricated_package', label: 'Fabricated packages', value: fabricatedPkg, color: 'var(--bad-fill)' },
      { id: 'invented_api', label: 'Invented APIs', value: inventedApi, color: 'var(--hot-fill)' },
      { id: 'non_existent_path', label: 'Bad file paths', value: badPath, color: 'var(--warn-fill)' },
      { id: 'contract_fabrication', label: 'Contract fabrications', value: contractErr, color: 'var(--viz-3)' },
      { id: 'test_fail', label: 'Compile / test failures', value: compileOrTestFail, color: 'var(--viz-1)' },
      { id: 'infra_armor', label: 'Gateway / safety blocks', value: infraOrArmor, color: 'var(--viz-0)' },
    ];
    const total = parts.reduce((sum, p) => sum + p.value, 0);
    return { parts, total };
  }, [runDetail?.trials]);

  // Filtered & sorted leaderboard rows
  const filteredLeaderboard = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = leaderboard.filter((r) => {
      if (selectedModelId && r.modelId !== selectedModelId) return false;
      if (!q) return true;
      return `${r.displayName} ${r.modelId} ${r.provider} ${r.tier}`.toLowerCase().includes(q);
    });
    return [...list].sort((a, b) => {
      switch (sortBy) {
        case 'hallucination':
          return a.hallucinationRate - b.hallucinationRate || b.passRate - a.passRate;
        case 'pass_rate':
          return b.passRate - a.passRate || b.avgCompositeScore - a.avgCompositeScore;
        case 'fastest':
          return a.p95LatencyMs - b.p95LatencyMs || a.p50LatencyMs - b.p50LatencyMs;
        default: {
          const aCost = a.costPerSolvedTaskUsd ?? Infinity;
          const bCost = b.costPerSolvedTaskUsd ?? Infinity;
          return aCost - bCost || b.passRate - a.passRate;
        }
      }
    });
  }, [leaderboard, searchQuery, sortBy, selectedModelId]);

  const navigateToRoutingHandoff = (targetModelId: string, sourceModelId?: string | null) => {
    navigate({
      page: 'models',
      view: 'routing',
      params: {
        action: 'apply_downgrade',
        targetModel: targetModelId,
        ...(sourceModelId && sourceModelId !== targetModelId ? { sourceModel: sourceModelId } : {}),
        ...(runDetail?.runId ? { evalRun: runDetail.runId } : {}),
      },
    });
  };

  const navigateToPlannerHandoff = (targetModelId: string) => {
    navigate({
      page: 'savings',
      view: 'plan',
      params: {
        targetModel: targetModelId,
        shiftPct: '50',
        ...(runDetail?.runId ? { evalRun: runDetail.runId } : {}),
      },
    });
  };

  if (loading && !overview) {
    return (
      <div className="space-y-[18px]" data-testid="model-evaluations-loading">
        <Skeleton className="h-[116px] rounded-2xl" />
        <Skeleton className="h-[108px] rounded-2xl" />
        <Grid>
          <Skeleton className="h-[340px] rounded-2xl [--span:7]" />
          <Skeleton className="h-[340px] rounded-2xl [--span:5]" />
        </Grid>
      </div>
    );
  }

  if (error && !overview) {
    return (
      <LoadError what="Model evaluations" detail={error} onRetry={() => void loadOverview()} />
    );
  }

  const effectiveOverview: EvalOverviewApiResponse = overview ?? {
    gatewayLive: false,
    socEnabled: false,
    canRunEvaluations: canRun,
    canUseSocLogs: false,
    evalDefaultMaxBudgetUsd: EVAL_DEFAULT_MAX_BUDGET_USD,
    evalHardMaxBudgetUsd: EVAL_HARD_MAX_BUDGET_USD,
    starterKitCaseCount: 6,
    suites: [],
    recentRuns: [],
    latestRunDetail: null,
  };

  const runOptions = effectiveOverview.recentRuns.map((r) => ({
    value: r.runId,
    label: `${r.suiteName ?? r.suiteId} · ${formatDateTime(r.createdAt)}`,
    hint: `${r.targetModels.length} models · ${r.completedTrials}/${r.totalTrials} trials · ${fmtUsdFine(r.totalCostUsd)} · ${r.status}`,
  }));

  const defaultWinnerId =
    verdict?.recommendedDefaultModelId ?? verdict?.bestValueModelId ?? leaderboard[0]?.modelId ?? null;
  const escalationModelId =
    verdict?.recommendedEscalationModelId ??
    leaderboard.find((r) => r.tier === 'frontier' && r.modelId !== defaultWinnerId)?.modelId ??
    null;
  const defaultWinnerRow = defaultWinnerId ? rowByModel.get(defaultWinnerId) ?? null : null;
  const escalationRow = escalationModelId ? rowByModel.get(escalationModelId) ?? null : null;
  const activeRunStatusMeta = runDetail ? runStatusLabel(runDetail.status) : null;

  return (
    <div className="space-y-[18px] pb-6" data-testid="model-evaluations-view">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
          {runOptions.length > 0 && runDetail ? (
            <SearchableSelect
              testId="eval-run-selector"
              ariaLabel="Select evaluation run"
              value={runDetail.runId}
              onChange={(id) => void handleSelectRun(id)}
              options={runOptions}
              placeholder="Select an evaluation run…"
              searchPlaceholder="Search evaluation runs…"
              className="w-full sm:w-[340px]"
            />
          ) : null}

          {runDetail && isEvalRunActive(runDetail.status) ? (
            <div
              data-testid="eval-live-status-bar"
              className="flex flex-wrap items-center gap-2 rounded-xl border border-accent-border bg-accent-subtle px-3 py-1.5"
            >
              <Chip tone="blue" icon={Loader2}>
                {activeRunStatusMeta?.label} {runDetail.completedTrials}/{runDetail.totalTrials} ·{' '}
                {fmtUsdFine(runDetail.totalCostUsd)} / {fmtUsdFine(runDetail.maxBudgetUsd)}
              </Chip>
              {canRun ? (
                <>
                  <button
                    type="button"
                    data-testid="btn-resume-eval-run"
                    disabled={resuming}
                    onClick={() => void handleResumeActiveRun()}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    <Play className="size-3 text-plot" aria-hidden="true" />
                    {resuming ? 'Running…' : 'Resume'}
                  </button>
                  <button
                    type="button"
                    data-testid="btn-cancel-eval-run"
                    disabled={canceling}
                    onClick={() => void handleCancelActiveRun()}
                    className="ledger-btn-secondary ledger-btn-sm border-status-blocked-border text-bad"
                  >
                    <Square className="size-3" aria-hidden="true" />
                    Cancel
                  </button>
                </>
              ) : null}
            </div>
          ) : runDetail && activeRunStatusMeta ? (
            <Chip tone={activeRunStatusMeta.tone}>
              {activeRunStatusMeta.label} · {fmtUsdFine(runDetail.totalCostUsd)} spent
            </Chip>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {canEditBudgetCaps ? (
            <>
              <button
                ref={capBtnRef}
                type="button"
                data-testid="btn-eval-budget-settings"
                onClick={() => setCapPopoverOpen((v) => !v)}
                className="ledger-btn-secondary"
              >
                <Settings2 className="size-3.5 text-plot" aria-hidden="true" />
                Eval spend cap ({fmtUsdFine(effectiveOverview.evalDefaultMaxBudgetUsd)} /{' '}
                {fmtUsdFine(effectiveOverview.evalHardMaxBudgetUsd)})
              </button>
              {capPopoverOpen ? (
                <Popover
                  anchor={capBtnRef}
                  align="right"
                  onClose={() => setCapPopoverOpen(false)}
                  className="w-[300px] p-4"
                >
                  <div className="space-y-3" data-testid="eval-budget-settings-popover">
                    <div>
                      <p className="text-body font-semibold text-secondary-ink">
                        Evaluation spend caps
                      </p>
                      <p className="text-caption text-muted">
                        Organization defaults for per-run evaluation limits (max $
                        {EVAL_ABSOLUTE_MAX_BUDGET_USD}).
                      </p>
                    </div>
                    <label className="block space-y-1">
                      <span className="ledger-label">Default eval budget (USD)</span>
                      <input
                        type="number"
                        data-testid="popover-eval-default-cap"
                        min="0.1"
                        max={EVAL_ABSOLUTE_MAX_BUDGET_USD}
                        step="0.5"
                        value={capDefaultInput}
                        onChange={(e) => setCapDefaultInput(e.target.value)}
                        className="ledger-input font-mono-tabular"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="ledger-label">Max eval budget cap (USD)</span>
                      <input
                        type="number"
                        data-testid="popover-eval-hard-cap"
                        min="0.5"
                        max={EVAL_ABSOLUTE_MAX_BUDGET_USD}
                        step="1"
                        value={capHardInput}
                        onChange={(e) => setCapHardInput(e.target.value)}
                        className="ledger-input font-mono-tabular"
                      />
                    </label>
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setCapPopoverOpen(false)}
                        className="ledger-btn-secondary ledger-btn-sm"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        data-testid="btn-save-eval-caps-popover"
                        disabled={savingCaps}
                        onClick={() => void handleSaveBudgetCaps()}
                        className="ledger-btn-primary ledger-btn-sm"
                      >
                        {savingCaps ? 'Saving…' : 'Save caps'}
                      </button>
                    </div>
                  </div>
                </Popover>
              ) : null}
            </>
          ) : null}

          <button
            type="button"
            data-testid="btn-manage-suites"
            onClick={() => setSuitesDrawerOpen(true)}
            className="ledger-btn-secondary"
          >
            <FolderKanban className="size-3.5" aria-hidden="true" />
            Manage suites ({effectiveOverview.suites.length})
          </button>
        </div>
      </div>

      {/* EMPTY STATE: Two-card launchpad before first run */}
      {!runDetail ? (
        <Card span={12} testId="eval-empty-launchpad">
          <div className="mx-auto max-w-3xl py-2">
            <EmptyArt
              scene="chart"
              title="Compare active coding models with verified data"
              detail="Measure cost per solved task, objective hallucination rate, Pass@1, and code quality through your live gateway before updating routing rules or budget scenarios."
            />

            <div className="mt-2 grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <button
                type="button"
                data-testid="eval-empty-start-logs"
                disabled={!canRun}
                onClick={() => setLauncher(true, { source: 'logs', suiteId: null })}
                className={cn(
                  'group flex flex-col items-start rounded-2xl border border-line bg-paper p-5 text-left transition-[border-color,box-shadow,transform] duration-200',
                  canRun
                    ? 'hover:-translate-y-0.5 hover:border-plot hover:bg-card hover:shadow-[var(--elevation-card-hover)]'
                    : 'cursor-not-allowed opacity-65',
                )}
              >
                <IconTile icon={ScrollText} tone="blue" size="md" />
                <span className="mt-3 text-body font-semibold text-secondary-ink">
                  Start from developer logs
                </span>
                <span className="mt-1 text-small text-mid">
                  Synthesize coding benchmarks from real activity telemetry or replay audited redacted
                  prompts against your baseline cost.
                </span>
                {canRun ? (
                  <span className="mt-3 inline-flex items-center gap-1 text-small font-semibold text-plot">
                    Browse developer logs
                    <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
                  </span>
                ) : null}
              </button>

              <button
                type="button"
                data-testid="eval-empty-start-scratch"
                disabled={!canRun}
                onClick={() => setLauncher(true, { source: 'scratch', suiteId: null })}
                className={cn(
                  'group flex flex-col items-start rounded-2xl border border-line bg-paper p-5 text-left transition-[border-color,box-shadow,transform] duration-200',
                  canRun
                    ? 'hover:-translate-y-0.5 hover:border-plot hover:bg-card hover:shadow-[var(--elevation-card-hover)]'
                    : 'cursor-not-allowed opacity-65',
                )}
              >
                <div className="flex w-full items-center justify-between">
                  <IconTile icon={FlaskConical} tone="good" size="md" />
                  <Chip tone="good">{effectiveOverview.starterKitCaseCount} ready tasks</Chip>
                </div>
                <span className="mt-3 text-body font-semibold text-secondary-ink">
                  Start from scratch with starter kit
                </span>
                <span className="mt-1 text-small text-mid">
                  Launch the Enterprise Starter Kit (API bugs, SQL schema, unit tests, security,
                  grounded SDK) or draft custom tasks with the Expert Agent.
                </span>
                {canRun ? (
                  <span className="mt-3 inline-flex items-center gap-1 text-small font-semibold text-plot">
                    Open starter kit
                    <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
                  </span>
                ) : null}
              </button>
            </div>

            {!canRun ? (
              <p className="mt-4 text-center text-caption text-muted">
                Read-only view. Organization admins, unit admins, and team managers can launch new
                evaluation runs.
              </p>
            ) : null}
          </div>
        </Card>
      ) : (
        <div
          aria-busy={loadingRun}
          className={cn('space-y-[18px] transition-opacity', loadingRun && 'opacity-60')}
        >
          {/* 1. Executive Verdict Banner */}
          {verdict ? (
            <Card span={12} testId="eval-executive-verdict" className="border-accent-border/80">
              <Outlook
                icon={Sparkles}
                tone="blue"
                title={
                  <span className="flex flex-wrap items-center gap-2">
                    <span>
                      {verdict.generatedBy === 'expert_agent'
                        ? 'Expert Coding Agent verdict'
                        : 'Evaluation verdict'}
                    </span>
                    {verdict.estimatedSavingsPct !== null && verdict.estimatedSavingsPct > 0 ? (
                      <Chip tone="good" icon={TrendingDown}>
                        Est. {verdict.estimatedSavingsPct}% lower cost / solved task
                      </Chip>
                    ) : null}
                    <Chip tone="plain">
                      {runDetail.judgeMode === 'expert_blind'
                        ? `Blind judge · ${runDetail.judgeModelId ?? 'Expert Agent'}`
                        : 'Deterministic checks ($0 judge)'}
                    </Chip>
                  </span>
                }
                detail={verdict.summary}
                action={
                  defaultWinnerRow ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        data-testid="btn-handoff-planner"
                        onClick={() => navigateToPlannerHandoff(defaultWinnerRow.modelId)}
                        className="ledger-btn-secondary"
                      >
                        <Coins className="size-3.5 text-plot" aria-hidden="true" />
                        Simulate in Scenario planner
                      </button>
                      {canManageRouting ? (
                        <button
                          type="button"
                          data-testid="btn-handoff-routing"
                          onClick={() =>
                            navigateToRoutingHandoff(
                              defaultWinnerRow.modelId,
                              escalationRow?.modelId ?? null,
                            )
                          }
                          className="ledger-btn-primary"
                        >
                          <ArrowRightLeft className="size-3.5" aria-hidden="true" />
                          Apply in Routing & fallbacks
                        </button>
                      ) : null}
                    </div>
                  ) : null
                }
              />

              {/* Winner summary badges + caveats */}
              {defaultWinnerRow ? (
                <div className="mt-3.5 flex flex-wrap items-center gap-2.5 border-t border-line pt-3">
                  <div className="inline-flex items-center gap-2 rounded-xl border border-line bg-paper px-3 py-1.5">
                    <VendorMark provider={defaultWinnerRow.provider} size={22} />
                    <span className="text-small font-semibold text-ink">
                      Best value default: {defaultWinnerRow.displayName}
                    </span>
                    <span className="font-mono-tabular text-caption text-mid">
                      {fmtUsdFine(defaultWinnerRow.costPerSolvedTaskUsd)}/solved ·{' '}
                      {fmtPct(defaultWinnerRow.hallucinationRate)} hal (95% CI{' '}
                      {fmtCi(defaultWinnerRow.hallucinationRateCi95)})
                    </span>
                  </div>
                  {escalationRow && escalationRow.modelId !== defaultWinnerRow.modelId ? (
                    <div className="inline-flex items-center gap-2 rounded-xl border border-line bg-paper px-3 py-1.5">
                      <VendorMark provider={escalationRow.provider} size={22} />
                      <span className="text-small font-medium text-ink">
                        Escalation tier: {escalationRow.displayName}
                      </span>
                      <span className="font-mono-tabular text-caption text-mid">
                        {fmtPct(escalationRow.passRate)} Pass@1
                      </span>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {verdict.caveats.length > 0 ? (
                <ul className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-caption text-mid">
                  {verdict.caveats.map((cav, idx) => (
                    <li key={idx} className="flex items-center gap-1.5">
                      <AlertTriangle className="size-3 shrink-0 text-warn" aria-hidden="true" />
                      <span>{cav}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </Card>
          ) : null}

          {/* 2. Hero KPI Strip */}
          {kpiWinners ? (
            <Card span={12} flush testId="eval-hero-kpis" label="Evaluation key metrics">
              <div className="grid grid-cols-1 divide-y divide-line sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
                {[
                  {
                    id: 'lowest-cost',
                    label: 'Lowest cost / solved task',
                    icon: Coins,
                    row: kpiWinners.lowestCost,
                    value: kpiWinners.lowestCost?.costPerSolvedTaskUsd ?? 0,
                    format: (v: number) => fmtUsdFine(v),
                    display: kpiWinners.lowestCost
                      ? fmtUsdFine(kpiWinners.lowestCost.costPerSolvedTaskUsd)
                      : '—',
                    chip:
                      kpiWinners.costSavingsVsMax !== null
                        ? { text: `${kpiWinners.costSavingsVsMax}% vs highest`, tone: 'good' as const }
                        : kpiWinners.lowestCost
                          ? { text: `${fmtPct(kpiWinners.lowestCost.passRate)} Pass@1`, tone: 'blue' as const }
                          : null,
                  },
                  {
                    id: 'lowest-hallucination',
                    label: 'Lowest hallucination rate',
                    icon: ShieldCheck,
                    row: kpiWinners.lowestHallucination,
                    value: (kpiWinners.lowestHallucination?.hallucinationRate ?? 0) * 100,
                    format: (v: number) => `${Math.round(v)}%`,
                    display: kpiWinners.lowestHallucination
                      ? fmtPct(kpiWinners.lowestHallucination.hallucinationRate)
                      : '—',
                    chip: kpiWinners.lowestHallucination
                      ? {
                          text: `95% CI ${fmtCi(kpiWinners.lowestHallucination.hallucinationRateCi95)}`,
                          tone:
                            kpiWinners.lowestHallucination.hallucinationRate === 0
                              ? ('good' as const)
                              : ('plain' as const),
                        }
                      : null,
                  },
                  {
                    id: 'highest-pass',
                    label: 'Highest Pass@1',
                    icon: Target,
                    row: kpiWinners.highestPass,
                    value: (kpiWinners.highestPass?.passRate ?? 0) * 100,
                    format: (v: number) => `${Math.round(v)}%`,
                    display: kpiWinners.highestPass ? fmtPct(kpiWinners.highestPass.passRate) : '—',
                    chip: kpiWinners.highestPass
                      ? {
                          text: `95% CI ${fmtCi(kpiWinners.highestPass.passRateCi95)}`,
                          tone: 'blue' as const,
                        }
                      : null,
                  },
                  {
                    id: 'fastest-p95',
                    label: 'Fastest p95 task time',
                    icon: Gauge,
                    row: kpiWinners.fastest,
                    value: kpiWinners.fastest?.p95LatencyMs ?? 0,
                    format: (v: number) => formatLatency(v),
                    display: kpiWinners.fastest ? formatLatency(kpiWinners.fastest.p95LatencyMs) : '—',
                    chip: kpiWinners.fastest
                      ? {
                          text: `p50 ${formatLatency(kpiWinners.fastest.p50LatencyMs)}`,
                          tone: 'plain' as const,
                        }
                      : null,
                  },
                ].map((item) => {
                  const isHighlighted = item.row && selectedModelId === item.row.modelId;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={`eval-kpi-${item.id}`}
                      onClick={() =>
                        item.row &&
                        setSelectedModelId((prev) =>
                          prev === item.row!.modelId ? null : item.row!.modelId,
                        )
                      }
                      className={cn(
                        'min-w-0 px-4 py-3.5 text-left transition-colors hover:bg-well/60',
                        isHighlighted && 'bg-accent-subtle/50',
                      )}
                    >
                      <span className="flex items-center gap-1.5 text-small text-mid">
                        <item.icon className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                        <span className="truncate">{item.label}</span>
                      </span>
                      <span className="mt-0.5 block text-display font-semibold tracking-[-0.025em] whitespace-nowrap text-secondary-ink">
                        <CountUp value={item.value} format={item.format} display={item.display} />
                      </span>
                      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5">
                        {item.row ? (
                          <span className="flex min-w-0 items-center gap-1.5">
                            <VendorMark provider={item.row.provider} size={18} />
                            <span className="text-caption font-medium whitespace-nowrap text-ink">
                              {item.row.displayName}
                            </span>
                          </span>
                        ) : (
                          <span className="text-caption text-muted">No passing trials</span>
                        )}
                        {item.chip ? <Chip tone={item.chip.tone}>{item.chip.text}</Chip> : null}
                      </div>
                    </button>
                  );
                })}
              </div>
            </Card>
          ) : null}

          {/* 3. Primary Comparison Charts */}
          <Grid>
            <Card
              span={7}
              wide
              icon={Target}
              tone="blue"
              title="Cost vs. coding quality"
              testId="eval-scatter-card"
              finding={
                defaultWinnerRow
                  ? `**${defaultWinnerRow.displayName}** leads value at ${fmtUsdFine(defaultWinnerRow.costPerSolvedTaskUsd)}/solved task and ${fmtPct(defaultWinnerRow.passRate)} Pass@1.`
                  : 'Select a model bubble to cross-highlight it in the leaderboard.'
              }
              info="Each bubble plots cost per solved task on the X-axis against Pass@1 coding success on the Y-axis. Bubble size reflects average tokens per task. Top-left models deliver the highest quality per dollar."
              action={
                selectedModelId ? (
                  <button
                    type="button"
                    data-testid="btn-clear-model-highlight"
                    onClick={() => setSelectedModelId(null)}
                    className="inline-flex items-center gap-1 rounded-full bg-accent-subtle px-2.5 py-0.5 text-caption font-semibold text-plot hover:bg-blue-1"
                  >
                    Filtered: {rowByModel.get(selectedModelId)?.displayName ?? selectedModelId}
                    <X className="size-3" aria-hidden="true" />
                  </button>
                ) : null
              }
            >
              <QuadrantScatterChart
                label="Cost per solved task versus coding Pass@1 rate"
                points={scatterPoints}
                xLabel="Cost per solved task (USD)"
                yLabel="Pass@1 (%)"
                xFormat={(v) => fmtUsdFine(v)}
                yFormat={(v) => `${Math.round(v)}%`}
                sizeLabel="Avg tokens / task"
                sizeFormat={(v) => formatTokens(v)}
                quadrantLabels={[
                  'Best value',
                  'Frontier premium',
                  'Budget trade-off',
                  'Dominated',
                ]}
                selectedId={selectedModelId}
                onSelect={(id) => setSelectedModelId((prev) => (prev === id ? null : id))}
                height={310}
              />
            </Card>

            <Card
              span={5}
              wide
              icon={ShieldAlert}
              tone="blue"
              title="Hallucinations, true cost & speed"
              testId="eval-secondary-charts-card"
              action={
                <Segmented
                  label="Comparison metric view"
                  testId="eval-comparison-tabs"
                  value={comparisonTab}
                  onChange={setComparisonTab}
                  options={[
                    { id: 'hallucinations', label: 'Hallucinations', testId: 'eval-tab-hallucinations' },
                    { id: 'cost', label: 'True cost', testId: 'eval-tab-cost' },
                    { id: 'latency', label: 'Latency', testId: 'eval-tab-latency' },
                  ]}
                />
              }
            >
              {comparisonTab === 'hallucinations' ? (
                <div className="space-y-3" data-testid="eval-chart-hallucinations">
                  <Legend
                    items={hallucinationSeries.map((s) => ({
                      label: s.label,
                      color: s.color,
                    }))}
                  />
                  <ColumnChart
                    label="Verified hallucinations by category per model"
                    x={shortModelLabels}
                    titles={fullModelTitles}
                    series={hallucinationSeries}
                    stacked
                    format={(v) => `${Math.round(v)}`}
                    height={256}
                    onSelect={(i) => {
                      const m = leaderboard[i];
                      if (m) setSelectedModelId((prev) => (prev === m.modelId ? null : m.modelId));
                    }}
                    selected={
                      selectedModelId
                        ? leaderboard.findIndex((r) => r.modelId === selectedModelId)
                        : null
                    }
                  />
                </div>
              ) : comparisonTab === 'cost' ? (
                <div className="space-y-3" data-testid="eval-chart-true-cost">
                  <Legend
                    items={trueCostSeries.map((s) => ({
                      label: s.label,
                      color: s.color,
                    }))}
                  />
                  <ColumnChart
                    label="Average attempt cost versus solved-task cost and 90% resolve cost"
                    x={shortModelLabels}
                    titles={fullModelTitles}
                    series={trueCostSeries}
                    format={(v) => fmtUsdFine(v)}
                    height={256}
                    onSelect={(i) => {
                      const m = leaderboard[i];
                      if (m) setSelectedModelId((prev) => (prev === m.modelId ? null : m.modelId));
                    }}
                    selected={
                      selectedModelId
                        ? leaderboard.findIndex((r) => r.modelId === selectedModelId)
                        : null
                    }
                  />
                </div>
              ) : (
                <div data-testid="eval-chart-latency">
                  <PercentileBandChart
                    mode="horizontal"
                    label="Task latency distribution per model"
                    items={latencyItems}
                    labels={{ p50: 'p50', p95: 'p95', p99: 'p99' }}
                    selectedId={selectedModelId}
                    onSelect={(id) => setSelectedModelId((prev) => (prev === id ? null : id))}
                  />
                </div>
              )}
            </Card>
          </Grid>

          {/* 4. Task-Level Diagnostic Row */}
          <Grid>
            <Card
              span={7}
              wide
              icon={Grid2x2}
              tone="blue"
              title="Model × task results"
              testId="eval-matrix-card"
              finding="Click any cell to inspect the Expert Agent rubric, hallucination evidence, code diff, and live Gateway trace."
            >
              <MatrixHeatmap
                label="Model by task composite scores and hallucination indicators"
                rows={matrixData.rows}
                cols={matrixData.cols}
                cells={matrixData.cells}
                tone="cobalt"
                maxValue={100}
                valueLabel="Composite score"
                format={(v) => `${Math.round(v)}/100`}
                showColSummary
                colSummaryLabel="Pass@1"
                onSelect={(rowKey, colKey) => {
                  const trial = matrixData.trialMap.get(`${rowKey}\u0000${colKey}`);
                  if (!trial) return;
                  const evalCase = runDetail.cases.find((c) => c.caseId === rowKey) ?? null;
                  setAuditSelection({ trial, evalCase });
                }}
              />
            </Card>

            <Card
              span={5}
              wide
              icon={AlertTriangle}
              tone="blue"
              title="Failure & hallucination causes"
              testId="eval-causes-card"
              finding={
                failureCauses.total === 0
                  ? 'Zero verified hallucinations or failures recorded in this run.'
                  : `**${pluralize(failureCauses.total, 'issue')}** logged across all candidate trials.`
              }
            >
              <div className="flex flex-1 flex-col justify-between gap-4">
                {failureCauses.total > 0 ? (
                  <DonutList
                    label="Breakdown of verified hallucinations and trial failures"
                    parts={failureCauses.parts}
                    centre={
                      <div className="text-center">
                        <span className="block font-mono-tabular text-title font-semibold text-secondary-ink">
                          {failureCauses.total}
                        </span>
                        <span className="block text-caption text-muted">findings</span>
                      </div>
                    }
                  />
                ) : (
                  <div className="flex items-center gap-2.5 rounded-xl border border-status-healthy-border bg-good-soft/60 px-4 py-4 text-small text-good">
                    <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
                    <span>All completed trials passed without detected hallucinations or errors.</span>
                  </div>
                )}

                {/* Concise Expert Agent takeaways */}
                <div className="space-y-2 border-t border-line pt-3">
                  <p className="text-caption font-semibold text-secondary-ink">
                    Key takeaways
                  </p>
                  <ul className="space-y-1.5 text-small text-mid">
                    {defaultWinnerRow ? (
                      <li className="flex items-start gap-2">
                        <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--viz-1)]" />
                        <span>
                          <strong className="font-semibold text-ink">
                            {defaultWinnerRow.displayName}
                          </strong>{' '}
                          reaches {fmtPct(defaultWinnerRow.passRate)} Pass@1 at{' '}
                          {fmtUsdFine(defaultWinnerRow.costPerSolvedTaskUsd)} per solved task.
                        </span>
                      </li>
                    ) : null}
                    {kpiWinners?.lowestHallucination ? (
                      <li className="flex items-start gap-2">
                        <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--good-fill)]" />
                        <span>
                          Lowest fabrication rate:{' '}
                          <strong className="font-semibold text-ink">
                            {kpiWinners.lowestHallucination.displayName}
                          </strong>{' '}
                          ({fmtPct(kpiWinners.lowestHallucination.hallucinationRate)}).
                        </span>
                      </li>
                    ) : null}
                    {verdict?.caveats[0] ? (
                      <li className="flex items-start gap-2">
                        <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--warn-fill)]" />
                        <span>{verdict.caveats[0]}</span>
                      </li>
                    ) : null}
                  </ul>
                </div>
              </div>
            </Card>
          </Grid>

          {/* 5. Full-Width Model Leaderboard */}
          <Card
            span={12}
            flush
            icon={Layers}
            tone="blue"
            title="Model leaderboard"
            testId="eval-leaderboard-card"
            action={
              <FilterBar
                actions={
                  selectedModelId ? (
                    <button
                      type="button"
                      onClick={() => setSelectedModelId(null)}
                      className="ledger-btn-secondary ledger-btn-sm"
                    >
                      Show all models
                    </button>
                  ) : null
                }
              >
                <SearchBox
                  value={searchQuery}
                  onChange={setSearchQuery}
                  label="Filter models"
                  placeholder="Filter models…"
                  testId="eval-leaderboard-search"
                />
                <FilterSelect
                  label="Sort leaderboard"
                  testId="eval-leaderboard-sort"
                  value={sortBy}
                  onChange={(next) => setSortBy(next as LeaderboardSortKey)}
                  defaultValue="value"
                  options={[
                    { value: 'value', label: 'Sort: Best value' },
                    { value: 'hallucination', label: 'Sort: Lowest hallucination' },
                    { value: 'pass_rate', label: 'Sort: Highest Pass@1' },
                    { value: 'fastest', label: 'Sort: Fastest p95' },
                  ]}
                />
              </FilterBar>
            }
          >
            <Table
              bare
              label="Model evaluation comparison leaderboard"
              minWidth={780}
              testId="eval-leaderboard-table"
            >
              <thead>
                <tr>
                  <Th>Model</Th>
                  <Th align="right">Pass@1</Th>
                  <Th align="right">Hallucination</Th>
                  <Th align="right">Cost / solved</Th>
                  <Th align="right">Tokens & cache</Th>
                  <Th align="right">Tool err</Th>
                  <Th align="right">Expert</Th>
                  <Th>Outcomes</Th>
                  <Th align="right">Actions</Th>
                </tr>
              </thead>
              <tbody>
                {filteredLeaderboard.map((row) => {
                  const failedCount = Math.max(0, row.cleanTrialsCount - row.passedCount);
                  const avgTotalTokens = Math.round(row.avgInputTokens + row.avgOutputTokens);
                  const isSelected = selectedModelId === row.modelId;
                  return (
                    <tr
                      key={row.modelId}
                      data-testid={`eval-leaderboard-row-${row.modelId}`}
                      className={cn(isSelected && 'bg-accent-subtle/40')}
                    >
                      <td>
                        <div className="flex items-center gap-2.5">
                          <VendorMark provider={row.provider} size={28} />
                          <div className="min-w-0">
                            <p className="font-semibold whitespace-nowrap text-ink">
                              {row.displayName}
                            </p>
                            <div className="mt-0.5 flex flex-wrap items-center gap-1 text-caption text-muted">
                              <span>{formatProviderLabel(row.provider)}</span>
                              <span>·</span>
                              <span>{formatTierLabel(row.tier)}</span>
                              {row.downgradedTrialsCount > 0 ? (
                                <Chip tone="warn">
                                  {row.downgradedTrialsCount} downgraded
                                </Chip>
                              ) : null}
                              {row.errorTrialsCount > 0 ? (
                                <Chip tone="bad">{row.errorTrialsCount} err</Chip>
                              ) : null}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="text-right font-mono-tabular">
                        <span className="block font-semibold text-ink">
                          {fmtPct(row.passRate)}
                        </span>
                        <span className="block text-caption text-muted">
                          CI {fmtCi(row.passRateCi95)}
                        </span>
                      </td>
                      <td className="text-right font-mono-tabular">
                        <span
                          className={cn(
                            'block font-semibold',
                            row.hallucinationRate === 0
                              ? 'text-good'
                              : row.hallucinationRate > 0.25
                                ? 'text-bad'
                                : 'text-ink',
                          )}
                        >
                          {fmtPct(row.hallucinationRate)}
                        </span>
                        <span className="block text-caption text-muted">
                          CI {fmtCi(row.hallucinationRateCi95)}
                        </span>
                      </td>
                      <td className="text-right font-mono-tabular">
                        <span className="block font-semibold text-secondary-ink">
                          {fmtUsdFine(row.costPerSolvedTaskUsd)}
                        </span>
                        <span className="block text-caption text-muted">
                          90%: {fmtUsdFine(row.costTo90PctConfidenceUsd)}
                        </span>
                      </td>
                      <td className="text-right font-mono-tabular">
                        <span className="block text-ink">{formatTokens(avgTotalTokens)}</span>
                        <span className="block text-caption text-muted">
                          {Math.round(row.cacheHitRate * 100)}% cached
                        </span>
                      </td>
                      <td className="text-right font-mono-tabular">
                        <span className="block text-ink">{fmtPct(row.toolErrorRate)}</span>
                        <span className="block text-caption text-muted">
                          {row.avgTurns.toFixed(1)} turns
                        </span>
                      </td>
                      <td className="text-right font-mono-tabular font-semibold text-secondary-ink">
                        {row.avgJudgeScore !== null
                          ? `${row.avgJudgeScore.toFixed(0)}/100`
                          : `${row.avgDeterministicScore.toFixed(0)} (det)`}
                      </td>
                      <td className="min-w-[84px]">
                        <SplitBar
                          height={10}
                          label={`${row.displayName} outcomes`}
                          parts={[
                            {
                              id: 'pass',
                              label: 'Passed',
                              value: row.passedCount,
                              color: 'var(--good-fill)',
                              display: `${row.passedCount}`,
                            },
                            {
                              id: 'fail',
                              label: 'Failed',
                              value: failedCount,
                              color: 'var(--warn-fill)',
                              display: `${failedCount}`,
                            },
                            {
                              id: 'err',
                              label: 'Errors / downgraded',
                              value: row.errorTrialsCount + row.downgradedTrialsCount,
                              color: 'var(--bad-fill)',
                              display: `${row.errorTrialsCount + row.downgradedTrialsCount}`,
                            },
                          ]}
                        />
                        <span className="mt-1 block font-mono-tabular text-caption text-muted">
                          {row.passedCount}/{row.cleanTrialsCount} passed
                        </span>
                      </td>
                      <td className="text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            data-testid={`btn-row-simulate-${row.modelId}`}
                            onClick={() => navigateToPlannerHandoff(row.modelId)}
                            className="ledger-btn-secondary ledger-btn-sm"
                          >
                            Simulate
                          </button>
                          {canManageRouting ? (
                            <button
                              type="button"
                              data-testid={`btn-row-route-${row.modelId}`}
                              onClick={() =>
                                navigateToRoutingHandoff(
                                  row.modelId,
                                  escalationRow?.modelId ?? null,
                                )
                              }
                              className="ledger-btn-secondary ledger-btn-sm border-plot/60 text-plot"
                            >
                              Route
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          </Card>
        </div>
      )}

      {/* Launcher Drawer */}
      <EvalRunLauncherDrawer
        open={isLauncherOpen}
        onClose={() => setLauncher(false)}
        overview={effectiveOverview}
        catalogModels={catalogModels}
        initialSourceMode={launcherSource}
        initialSuiteId={launcherSuiteId}
        onRunCreatedOrUpdated={(detail) => {
          setRunDetail(detail);
          setOverview((prev) => {
            if (!prev) return prev;
            const exists = prev.recentRuns.some((r) => r.runId === detail.runId);
            return {
              ...prev,
              recentRuns: exists
                ? prev.recentRuns.map((r) => (r.runId === detail.runId ? detail : r))
                : [detail, ...prev.recentRuns],
              latestRunDetail: detail,
            };
          });
        }}
        onSuiteSaved={(suite) => {
          setOverview((prev) => {
            if (!prev) return prev;
            const exists = prev.suites.some((s) => s.suiteId === suite.suiteId);
            return {
              ...prev,
              suites: exists
                ? prev.suites.map((s) => (s.suiteId === suite.suiteId ? suite : s))
                : [suite, ...prev.suites],
            };
          });
        }}
      />

      {/* Trial Audit Drawer */}
      <EvalTrialAuditDrawer
        open={Boolean(auditSelection)}
        onClose={() => setAuditSelection(null)}
        trial={auditSelection?.trial ?? null}
        evalCase={auditSelection?.evalCase ?? null}
        modelDisplayName={
          auditSelection
            ? rowByModel.get(auditSelection.trial.modelId)?.displayName ??
              auditSelection.trial.modelId
            : ''
        }
        modelProvider={
          auditSelection
            ? rowByModel.get(auditSelection.trial.modelId)?.provider ?? 'google'
            : 'google'
        }
        judgeModelId={runDetail?.judgeModelId ?? null}
      />

      {/* Saved Suites Manager Drawer */}
      <SlideOverDrawer
        open={suitesDrawerOpen}
        onClose={() => setSuitesDrawerOpen(false)}
        title="Evaluation suites"
        subtitle="Reuse saved task suites or launch a new comparison run."
        widthClass="max-w-xl"
        testId="eval-suites-drawer"
        footer={
          canRun ? (
            <button
              type="button"
              onClick={() => {
                setSuitesDrawerOpen(false);
                setLauncher(true, { source: 'scratch', suiteId: null });
              }}
              className="ledger-btn-primary"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              New evaluation
            </button>
          ) : null
        }
      >
        {effectiveOverview.suites.length === 0 ? (
          <EmptyArt
            size="sm"
            scene="list"
            title="No saved evaluation suites yet"
            detail="Suites you create from developer logs or the Enterprise Starter Kit appear here."
          />
        ) : (
          <div className="space-y-2.5">
            {effectiveOverview.suites.map((suite) => (
              <div
                key={suite.suiteId}
                data-testid={`eval-suite-item-${suite.suiteId}`}
                className="flex items-start justify-between gap-3 rounded-xl border border-line bg-paper p-3.5"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-body font-semibold text-ink">{suite.name}</span>
                    <Chip tone={suite.containsSocPrompt ? 'warn' : 'plain'}>
                      {suite.sourceMode === 'logs_soc'
                        ? 'Log replay'
                        : suite.sourceMode === 'logs_telemetry'
                          ? 'Telemetry task'
                          : 'Scratch'}
                    </Chip>
                  </div>
                  {suite.description ? (
                    <p className="mt-0.5 text-small text-mid">{suite.description}</p>
                  ) : null}
                  <p className="mt-1 text-caption text-muted">
                    {pluralize(suite.cases?.length ?? suite.caseCount ?? 0, 'task')} · Updated{' '}
                    {formatDateTime(suite.updatedAt)}
                  </p>
                </div>
                {canRun ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setSuitesDrawerOpen(false);
                        setLauncher(true, {
                          source: suite.sourceMode === 'scratch' ? 'scratch' : 'logs',
                          suiteId: suite.suiteId,
                        });
                      }}
                      className="ledger-btn-secondary ledger-btn-sm"
                    >
                      Run
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete ${suite.name}`}
                      onClick={() => void handleDeleteSuite(suite.suiteId)}
                      className="grid size-8 place-items-center rounded-lg text-muted hover:bg-bad-soft hover:text-bad"
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </SlideOverDrawer>
    </div>
  );
}
