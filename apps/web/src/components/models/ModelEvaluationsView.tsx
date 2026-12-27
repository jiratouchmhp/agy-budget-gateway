import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  EVAL_ABSOLUTE_MAX_BUDGET_USD,
  EVAL_DEFAULT_MAX_BUDGET_USD,
  EVAL_HARD_MAX_BUDGET_USD,
  buildDeterministicEvalVerdict,
  type EvalCase,
  type EvalModelComparisonRow,
  type EvalRun,
  type EvalRunDetail,
  type EvalSuite,
  type EvalTrial,
  type ModelCatalogEntry,
} from '@agy/shared';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  ArrowRightLeft,
  Award,
  Calculator,
  Check,
  CheckCircle2,
  ChevronDown,
  Coins,
  Eye,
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
import { Legend } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { SERIES_COLORS, NEUTRAL_COLOR } from '../ui/colors';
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
  PercentileBandChart,
  QuadrantScatterChart,
  type QuadrantScatterPoint,
} from '../viz';
import { EvalRunLauncherDrawer } from './EvalRunLauncherDrawer';
import { EvalTrialAuditDrawer } from './EvalTrialAuditDrawer';

export type ComparisonChartTab = 'cost' | 'latency' | 'hallucinations';
export type ScatterMetricMode = 'quality' | 'pass_rate';
export type MatrixDisplayMode = 'cost' | 'speed' | 'score';
export type ScorecardViewTab = 'quality' | 'findings';
export type LeaderboardSortKey = 'value' | 'hallucination' | 'pass_rate' | 'fastest';

export interface ModelEvaluationsViewProps {
  launcherOpen?: boolean;
  onLauncherOpenChange?: (open: boolean) => void;
  /** Optional preloaded overview for SSR / unit tests. */
  initialOverview?: EvalOverviewApiResponse | null;
  /** Optional preloaded active run detail for SSR / unit tests. */
  initialRunDetail?: EvalRunDetail | null;
  /** Optional preloaded catalog models for SSR / unit tests. */
  initialModels?: readonly ModelCatalogEntry[];
  /** Optional initial view overrides for SSR / unit tests. */
  initialComparisonTab?: ComparisonChartTab;
  initialScatterMetric?: ScatterMetricMode;
  initialMatrixMode?: MatrixDisplayMode;
  initialImpactVolume?: number;
  initialMethodNotesOpen?: boolean;
  initialScorecardTab?: ScorecardViewTab;
}

export const IMPACT_VOLUME_PRESETS = [500, 2000, 10000] as const;

export interface MonthlyImpactEstimate {
  tasksPerMonth: number;
  baselineUnitCostUsd: number;
  recommendedUnitCostUsd: number;
  baselineMonthlyUsd: number;
  recommendedMonthlyUsd: number;
  monthlySavingsUsd: number;
  annualSavingsUsd: number;
  savingsPct: number;
  baselineBarWidthPct: number;
  recommendedBarWidthPct: number;
}

export interface QualityDimensionModelScore {
  modelId: string;
  displayName: string;
  provider: string;
  score: number;
  color: string;
}

export interface QualityDimensionGroup {
  id: string;
  label: string;
  models: QualityDimensionModelScore[];
}

function fmtUsdFine(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return '—';
  if (usd === 0) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return formatCurrency(usd, 2);
}

function fmtCapCompact(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return '—';
  if (Number.isInteger(usd)) return `$${usd.toLocaleString('en-US')}`;
  return fmtUsdFine(usd);
}

function fmtMonthlyUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0';
  if (usd < 10) return formatCurrency(usd, 2);
  if (usd < 100 && Math.abs(usd - Math.round(usd)) >= 0.005) return formatCurrency(usd, 2);
  return formatCurrency(Math.round(usd), 0);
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

function formatLanguageLabel(language: string): string {
  const lower = language.trim().toLowerCase();
  if (lower === 'typescript' || lower === 'ts') return 'TypeScript';
  if (lower === 'javascript' || lower === 'js') return 'JavaScript';
  if (lower === 'python' || lower === 'py') return 'Python';
  if (lower === 'sql') return 'SQL';
  if (lower === 'go' || lower === 'golang') return 'Go';
  return language ? language[0].toUpperCase() + language.slice(1) : 'Code';
}

function runStatusLabel(
  status: EvalRun['status'],
): { label: string; tone: 'good' | 'blue' | 'warn' | 'bad' | 'plain' } {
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

function rowHallucinationTotal(row: EvalModelComparisonRow): number {
  const b = row.hallucinationsByCategory;
  return (
    b.fabricated_package +
    b.invented_api +
    b.non_existent_path +
    b.contract_fabrication
  );
}

/**
 * Distills multi-sentence or legacy verbose verdict prose down to one crisp human
 * sentence for the Decision Hero, while signaling whether fuller prose lives in notes.
 */
export function distillVerdictSentence(summary: string): { short: string; wasTrimmed: boolean } {
  const trimmed = summary.trim().replace(/\s+/g, ' ');
  if (!trimmed) return { short: '', wasTrimmed: false };
  const abbrev = /\b(?:vs|est|eg|ie|etc|approx|avg|min|max|e\.g|i\.e)\.$/i;
  const re = /[.!?](?=\s+\S)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) {
    const candidate = trimmed.slice(0, m.index + 1).trim();
    if (abbrev.test(candidate)) continue;
    const remainder = trimmed.slice(m.index + 1).trim();
    if (remainder.length > 0 && (trimmed.length > 150 || candidate.length >= 24)) {
      return { short: candidate, wasTrimmed: true };
    }
  }
  if (trimmed.length > 180) {
    const clauseBreak = trimmed.search(/[;—]\s+/);
    if (clauseBreak > 40 && clauseBreak <= 155) {
      return { short: `${trimmed.slice(0, clauseBreak).trim()}.`, wasTrimmed: true };
    }
  }
  return { short: trimmed, wasTrimmed: false };
}

export function getTotalHallucinations(leaderboard: readonly EvalModelComparisonRow[]): number {
  return leaderboard.reduce((sum, row) => sum + rowHallucinationTotal(row), 0);
}

export function allModelsTiePassRate(leaderboard: readonly EvalModelComparisonRow[]): boolean {
  const eligible = leaderboard.filter((r) => r.cleanTrialsCount > 0);
  if (eligible.length <= 1) return false;
  const firstPct = Math.round(eligible[0].passRate * 100);
  return eligible.every((r) => Math.round(r.passRate * 100) === firstPct);
}

export function getDefaultScatterMetric(
  leaderboard: readonly EvalModelComparisonRow[],
): ScatterMetricMode {
  return allModelsTiePassRate(leaderboard) ? 'quality' : 'pass_rate';
}

export function getDefaultComparisonTab(
  leaderboard: readonly EvalModelComparisonRow[],
): ComparisonChartTab {
  return getTotalHallucinations(leaderboard) > 0 ? 'hallucinations' : 'cost';
}

export function getDefaultMatrixMode(
  leaderboard: readonly EvalModelComparisonRow[],
): MatrixDisplayMode {
  const eligible = leaderboard.filter((r) => r.cleanTrialsCount > 0);
  if (eligible.length > 1 && eligible.every((r) => Math.round(r.passRate * 100) === 100)) {
    return 'cost';
  }
  return 'score';
}

export function pickDefaultBaselineModelId(
  leaderboard: readonly EvalModelComparisonRow[],
  recommendedModelId: string | null,
): string | null {
  const eligible = leaderboard.filter((r) => r.cleanTrialsCount > 0);
  const pool = eligible.length > 0 ? eligible : [...leaderboard];
  if (pool.length === 0) return null;
  const passingOthers = pool.filter(
    (r) => r.passedCount > 0 && r.modelId !== recommendedModelId,
  );
  const others = pool.filter((r) => r.modelId !== recommendedModelId);
  const candidates = passingOthers.length > 0 ? passingOthers : others.length > 0 ? others : pool;
  const sorted = [...candidates].sort((a, b) => {
    const costB = b.costPerSolvedTaskUsd ?? b.avgCostPerTaskUsd;
    const costA = a.costPerSolvedTaskUsd ?? a.avgCostPerTaskUsd;
    return costB - costA || b.avgCostPerTaskUsd - a.avgCostPerTaskUsd;
  });
  return sorted[0]?.modelId ?? null;
}

export function computeMonthlyImpactEstimate(
  tasksPerMonth: number,
  baselineRow: EvalModelComparisonRow | null,
  recommendedRow: EvalModelComparisonRow | null,
): MonthlyImpactEstimate | null {
  if (!baselineRow || !recommendedRow) return null;
  const safeTasks = Math.max(1, Math.round(Number.isFinite(tasksPerMonth) ? tasksPerMonth : 2000));
  const baselineUnitCostUsd = baselineRow.costPerSolvedTaskUsd ?? baselineRow.avgCostPerTaskUsd;
  const recommendedUnitCostUsd =
    recommendedRow.costPerSolvedTaskUsd ?? recommendedRow.avgCostPerTaskUsd;
  const baselineMonthlyUsd = baselineUnitCostUsd * safeTasks;
  const recommendedMonthlyUsd = recommendedUnitCostUsd * safeTasks;
  const monthlySavingsUsd = Math.max(0, baselineMonthlyUsd - recommendedMonthlyUsd);
  const annualSavingsUsd = monthlySavingsUsd * 12;
  const savingsPct =
    baselineMonthlyUsd > 0
      ? Math.max(
          0,
          Math.round(((baselineMonthlyUsd - recommendedMonthlyUsd) / baselineMonthlyUsd) * 100),
        )
      : 0;
  const maxMonthly = Math.max(baselineMonthlyUsd, recommendedMonthlyUsd, 0.0001);
  return {
    tasksPerMonth: safeTasks,
    baselineUnitCostUsd,
    recommendedUnitCostUsd,
    baselineMonthlyUsd,
    recommendedMonthlyUsd,
    monthlySavingsUsd,
    annualSavingsUsd,
    savingsPct,
    baselineBarWidthPct: Math.max(6, Math.round((baselineMonthlyUsd / maxMonthly) * 100)),
    recommendedBarWidthPct: Math.max(6, Math.round((recommendedMonthlyUsd / maxMonthly) * 100)),
  };
}

export function buildQualityScorecardGroups(
  leaderboard: readonly EvalModelComparisonRow[],
  trials: readonly EvalTrial[],
  winnerModelId: string | null,
): { mode: 'expert' | 'deterministic'; groups: QualityDimensionGroup[]; legend: Array<{ modelId: string; displayName: string; provider: string; color: string }> } {
  const orderedModels = [...leaderboard].sort((a, b) => {
    if (a.modelId === winnerModelId) return -1;
    if (b.modelId === winnerModelId) return 1;
    return b.avgCompositeScore - a.avgCompositeScore;
  });

  const colorByModel = new Map<string, string>();
  orderedModels.forEach((m, idx) => {
    colorByModel.set(m.modelId, SERIES_COLORS[idx % SERIES_COLORS.length] ?? NEUTRAL_COLOR);
  });

  const legend = orderedModels.map((m) => ({
    modelId: m.modelId,
    displayName: m.displayName,
    provider: m.provider,
    color: colorByModel.get(m.modelId) ?? SERIES_COLORS[0],
  }));

  const cleanTrialsByModel = new Map<string, EvalTrial[]>();
  for (const t of trials) {
    if ((t.status === 'passed' || t.status === 'failed') && !t.wasDowngraded) {
      const list = cleanTrialsByModel.get(t.modelId);
      if (list) list.push(t);
      else cleanTrialsByModel.set(t.modelId, [t]);
    }
  }

  const hasExpertRubrics = trials.some((t) => t.judgeRubric !== null && t.judgeRubric !== undefined);

  if (hasExpertRubrics) {
    const dimensions: Array<{
      id: 'correctness' | 'groundedness' | 'codeQuality' | 'security';
      label: string;
    }> = [
      { id: 'correctness', label: 'Correctness' },
      { id: 'groundedness', label: 'Groundedness' },
      { id: 'codeQuality', label: 'Code quality' },
      { id: 'security', label: 'Security' },
    ];

    const groups: QualityDimensionGroup[] = dimensions.map((dim) => ({
      id: dim.id,
      label: dim.label,
      models: orderedModels.map((row) => {
        const modelTrials = cleanTrialsByModel.get(row.modelId) ?? trials.filter((t) => t.modelId === row.modelId);
        const rubrics = modelTrials
          .map((t) => t.judgeRubric?.[dim.id])
          .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
        const avg =
          rubrics.length > 0
            ? Math.round(rubrics.reduce((s, v) => s + v, 0) / rubrics.length)
            : Math.round(row.avgJudgeScore ?? row.avgDeterministicScore);
        return {
          modelId: row.modelId,
          displayName: row.displayName,
          provider: row.provider,
          score: Math.max(0, Math.min(100, avg)),
          color: colorByModel.get(row.modelId) ?? SERIES_COLORS[0],
        };
      }),
    }));

    return { mode: 'expert', groups, legend };
  }

  const detGroups: QualityDimensionGroup[] = [
    {
      id: 'pass_rate',
      label: 'Test pass rate',
      models: orderedModels.map((row) => ({
        modelId: row.modelId,
        displayName: row.displayName,
        provider: row.provider,
        score: Math.round(row.passRate * 100),
        color: colorByModel.get(row.modelId) ?? SERIES_COLORS[0],
      })),
    },
    {
      id: 'compile_rate',
      label: 'Build & compile',
      models: orderedModels.map((row) => ({
        modelId: row.modelId,
        displayName: row.displayName,
        provider: row.provider,
        score: Math.round(row.compilePassRate * 100),
        color: colorByModel.get(row.modelId) ?? SERIES_COLORS[0],
      })),
    },
    {
      id: 'groundedness',
      label: 'Groundedness',
      models: orderedModels.map((row) => ({
        modelId: row.modelId,
        displayName: row.displayName,
        provider: row.provider,
        score: Math.round((1 - row.hallucinationRate) * 100),
        color: colorByModel.get(row.modelId) ?? SERIES_COLORS[0],
      })),
    },
    {
      id: 'tool_reliability',
      label: 'Tool reliability',
      models: orderedModels.map((row) => ({
        modelId: row.modelId,
        displayName: row.displayName,
        provider: row.provider,
        score: Math.round((1 - row.toolErrorRate) * 100),
        color: colorByModel.get(row.modelId) ?? SERIES_COLORS[0],
      })),
    },
  ];

  return { mode: 'deterministic', groups: detGroups, legend };
}

export function pickTrialForModelInspect(
  trials: readonly EvalTrial[],
  modelId: string,
): EvalTrial | null {
  const modelTrials = trials.filter((t) => t.modelId === modelId);
  if (modelTrials.length === 0) return null;
  return (
    modelTrials.find((t) => t.hallucinationCount > 0) ??
    modelTrials.find((t) => t.status === 'failed' || t.status === 'error') ??
    modelTrials.find((t) => t.status === 'passed') ??
    modelTrials[0]
  );
}

/**
 * Decision-First Preline v5 Pro Coding Model Evaluations screen:
 * 3-second Decision Hero Card, smart-default Cost vs. Quality scatter (strictly 0–100%)
 * and Cost/Speed/Hallucinations panel, built-in Monthly Cost Impact calculator + Expert
 * Quality Scorecard, interactive Cost/Speed/Score Task-by-Task results grid, and clean
 * Model comparison table with direct trial inspection.
 */
export function ModelEvaluationsView({
  launcherOpen = false,
  onLauncherOpenChange,
  initialOverview = null,
  initialRunDetail = null,
  initialModels,
  initialComparisonTab,
  initialScatterMetric,
  initialMatrixMode,
  initialImpactVolume,
  initialMethodNotesOpen = false,
  initialScorecardTab,
}: ModelEvaluationsViewProps) {
  const { route, navigate } = useRouter();
  const { can } = useSession();
  const { pushToast } = useToast();

  const canRun = can.canRunModelEvaluations;
  const canManageRouting = can.canManageModelsAndVault;
  const canEditBudgetCaps = can.canManageSettingsAndGuardrails;

  const initialDetail = initialRunDetail ?? initialOverview?.latestRunDetail ?? null;
  const initialLeaderboard = initialDetail?.leaderboard ?? [];
  const initialVerdict = initialDetail
    ? initialDetail.verdict ?? buildDeterministicEvalVerdict(initialLeaderboard)
    : null;
  const initialWinnerId =
    initialVerdict?.recommendedDefaultModelId ??
    initialVerdict?.bestValueModelId ??
    initialLeaderboard[0]?.modelId ??
    null;

  const [overview, setOverview] = useState<EvalOverviewApiResponse | null>(initialOverview);
  const [runDetail, setRunDetail] = useState<EvalRunDetail | null>(initialDetail);
  const [catalogModels, setCatalogModels] = useState<readonly ModelCatalogEntry[]>(
    initialModels ?? [],
  );
  const [loading, setLoading] = useState<boolean>(initialOverview === null);
  const [loadingRun, setLoadingRun] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  // Interactive cross-highlight & smart-default view controls
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [methodNotesOpen, setMethodNotesOpen] = useState<boolean>(initialMethodNotesOpen);
  const [scatterMetric, setScatterMetric] = useState<ScatterMetricMode>(
    () => initialScatterMetric ?? getDefaultScatterMetric(initialLeaderboard),
  );
  const [comparisonTab, setComparisonTab] = useState<ComparisonChartTab>(
    () => initialComparisonTab ?? getDefaultComparisonTab(initialLeaderboard),
  );
  const [matrixMode, setMatrixMode] = useState<MatrixDisplayMode>(
    () => initialMatrixMode ?? getDefaultMatrixMode(initialLeaderboard),
  );
  const [scorecardTab, setScorecardTab] = useState<ScorecardViewTab>(
    () =>
      initialScorecardTab ??
      (getTotalHallucinations(initialLeaderboard) > 0 ||
      (initialDetail?.trials ?? []).some((t) => t.status === 'failed' || t.status === 'error')
        ? 'findings'
        : 'quality'),
  );

  // Built-in Monthly Cost Impact calculator state
  const [impactTasksPerMonth, setImpactTasksPerMonth] = useState<number>(
    initialImpactVolume ?? 2000,
  );
  const [impactCustomInput, setImpactCustomInput] = useState<string>(
    String(initialImpactVolume ?? 2000),
  );
  const [impactBaselineModelId, setImpactBaselineModelId] = useState<string | null>(() =>
    pickDefaultBaselineModelId(initialLeaderboard, initialWinnerId),
  );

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
  const syncedRunIdRef = useRef<string | null>(initialDetail?.runId ?? null);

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

  const applySmartDefaultsForRun = useCallback((detail: EvalRunDetail | null) => {
    if (!detail) return;
    const lb = detail.leaderboard ?? [];
    const v = detail.verdict ?? buildDeterministicEvalVerdict(lb);
    const winId = v.recommendedDefaultModelId ?? v.bestValueModelId ?? lb[0]?.modelId ?? null;
    const hasFailures =
      getTotalHallucinations(lb) > 0 ||
      detail.trials.some(
        (t) =>
          t.status === 'failed' ||
          t.status === 'error' ||
          t.modelArmorVerdict?.toUpperCase() === 'BLOCKED',
      );
    setScatterMetric(getDefaultScatterMetric(lb));
    setComparisonTab(getDefaultComparisonTab(lb));
    setMatrixMode(getDefaultMatrixMode(lb));
    setScorecardTab(hasFailures ? 'findings' : 'quality');
    setImpactBaselineModelId(pickDefaultBaselineModelId(lb, winId));
    setMethodNotesOpen(false);
    setSelectedModelId(null);
  }, []);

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
      let activeDetail = ov.latestRunDetail;
      if (requestedRunId && requestedRunId !== ov.latestRunDetail?.runId) {
        try {
          activeDetail = await getEvalRunDetail(requestedRunId);
        } catch {
          activeDetail = ov.latestRunDetail;
        }
      }
      setRunDetail(activeDetail);
      if (activeDetail && syncedRunIdRef.current !== activeDetail.runId) {
        syncedRunIdRef.current = activeDetail.runId;
        applySmartDefaultsForRun(activeDetail);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Please try again.');
    } finally {
      setLoading(false);
    }
  }, [route?.params.evalRun, applySmartDefaultsForRun]);

  useEffect(() => {
    if (initialOverview !== null) return;
    void loadOverview();
  }, [initialOverview, loadOverview]);

  useEffect(() => () => resumeAbortRef.current?.abort(), []);

  async function handleSelectRun(runId: string) {
    if (!runId || runId === runDetail?.runId) return;
    setLoadingRun(true);
    try {
      const detail = await getEvalRunDetail(runId);
      setRunDetail(detail);
      syncedRunIdRef.current = detail.runId;
      applySmartDefaultsForRun(detail);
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
      applySmartDefaultsForRun(current);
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
        description: `Default ${fmtCapCompact(defVal)} · Max cap ${fmtCapCompact(hardVal)} per run.`,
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

  const defaultWinnerId =
    verdict?.recommendedDefaultModelId ??
    verdict?.bestValueModelId ??
    leaderboard[0]?.modelId ??
    null;
  const escalationModelId =
    verdict?.recommendedEscalationModelId ??
    leaderboard.find((r) => r.tier === 'frontier' && r.modelId !== defaultWinnerId)?.modelId ??
    null;
  const defaultWinnerRow = defaultWinnerId ? rowByModel.get(defaultWinnerId) ?? null : null;
  const escalationRow = escalationModelId ? rowByModel.get(escalationModelId) ?? null : null;

  const totalHallucinations = useMemo(
    () => getTotalHallucinations(leaderboard),
    [leaderboard],
  );
  const totalCleanTrials = useMemo(
    () => leaderboard.reduce((sum, r) => sum + r.cleanTrialsCount, 0),
    [leaderboard],
  );

  // Comparison anchors for Decision Hero proof tiles
  const heroComparisons = useMemo(() => {
    if (!defaultWinnerRow) return null;
    const others = leaderboard.filter(
      (r) => r.modelId !== defaultWinnerRow.modelId && r.cleanTrialsCount > 0,
    );
    const passingOthers = others.filter((r) => r.passedCount > 0);
    const costPool = passingOthers.length > 0 ? passingOthers : others;

    const highestCostRow =
      [...costPool].sort(
        (a, b) =>
          (b.costPerSolvedTaskUsd ?? b.avgCostPerTaskUsd) -
          (a.costPerSolvedTaskUsd ?? a.avgCostPerTaskUsd),
      )[0] ?? null;

    const winnerCost = defaultWinnerRow.costPerSolvedTaskUsd ?? defaultWinnerRow.avgCostPerTaskUsd;
    const highestCost = highestCostRow
      ? highestCostRow.costPerSolvedTaskUsd ?? highestCostRow.avgCostPerTaskUsd
      : null;

    const costSavingsPct =
      highestCost !== null && highestCost > winnerCost && highestCost > 0
        ? Math.round(((highestCost - winnerCost) / highestCost) * 100)
        : verdict?.estimatedSavingsPct !== null && verdict?.estimatedSavingsPct !== undefined && verdict.estimatedSavingsPct > 0
          ? Math.round(verdict.estimatedSavingsPct)
          : null;

    const slowestRow =
      [...others].sort((a, b) => b.p95LatencyMs - a.p95LatencyMs)[0] ?? null;
    const speedCompareRow =
      highestCostRow && highestCostRow.p95LatencyMs > defaultWinnerRow.p95LatencyMs
        ? highestCostRow
        : slowestRow && slowestRow.p95LatencyMs > defaultWinnerRow.p95LatencyMs
          ? slowestRow
          : highestCostRow ?? slowestRow;

    const speedFasterPct =
      speedCompareRow &&
      speedCompareRow.p95LatencyMs > defaultWinnerRow.p95LatencyMs &&
      speedCompareRow.p95LatencyMs > 0
        ? Math.round(
            ((speedCompareRow.p95LatencyMs - defaultWinnerRow.p95LatencyMs) /
              speedCompareRow.p95LatencyMs) *
              100,
          )
        : null;

    return {
      winnerCost,
      highestCostRow,
      highestCost,
      costSavingsPct,
      speedCompareRow,
      speedFasterPct,
    };
  }, [leaderboard, defaultWinnerRow, verdict?.estimatedSavingsPct]);

  // Distilled 1-liner + collapsible Method notes
  const distilledSummary = useMemo(
    () => distillVerdictSentence(verdict?.summary ?? ''),
    [verdict?.summary],
  );
  const methodNotes = useMemo(() => {
    const notes: Array<{ id: string; text: string; kind: 'summary' | 'caveat' }> = [];
    if (distilledSummary.wasTrimmed && verdict?.summary) {
      notes.push({ id: 'full-summary', text: verdict.summary.trim(), kind: 'summary' });
    }
    (verdict?.caveats ?? []).forEach((cav, idx) => {
      notes.push({ id: `caveat-${idx}`, text: cav, kind: 'caveat' });
    });
    return notes;
  }, [distilledSummary.wasTrimmed, verdict]);

  // Quadrant scatter data: strictly bounded 0..100 on Y axis
  const scatterPoints = useMemo<QuadrantScatterPoint[]>(() => {
    return leaderboard
      .filter((r) => r.cleanTrialsCount > 0)
      .map((r) => {
        const effectiveCost = r.costPerSolvedTaskUsd ?? r.avgCostPerTaskUsd;
        const avgTokens = Math.round(r.avgInputTokens + r.avgOutputTokens);
        const isBestValue =
          verdict?.bestValueModelId === r.modelId ||
          verdict?.recommendedDefaultModelId === r.modelId;
        const isEscalation = verdict?.recommendedEscalationModelId === r.modelId;
        const yVal =
          scatterMetric === 'quality'
            ? Math.round(r.avgCompositeScore)
            : Math.round(r.passRate * 100);
        return {
          id: r.modelId,
          label: r.displayName,
          x: effectiveCost,
          y: yVal,
          size: Math.max(100, avgTokens),
          tone: isBestValue
            ? 'good'
            : isEscalation
              ? 'cobalt'
              : r.hallucinationRate > 0.25
                ? 'hot'
                : 'neutral',
          meta: [
            { label: 'Pass@1', value: `${fmtPct(r.passRate)} (${r.passedCount}/${r.cleanTrialsCount})` },
            { label: 'Quality score', value: `${r.avgCompositeScore.toFixed(1)}/100` },
            { label: 'Hallucinations', value: `${rowHallucinationTotal(r)} (${fmtPct(r.hallucinationRate)})` },
            { label: 'p95 speed', value: formatLatency(r.p95LatencyMs) },
          ],
        };
      });
  }, [leaderboard, verdict, scatterMetric]);

  // Right chart series: Cost (2 crisp bars), Speed (horizontal bands), Hallucinations (stacked or 4-tile scorecard)
  const shortModelLabels = useMemo(
    () =>
      leaderboard.map((r) =>
        r.displayName.length > 16 ? `${r.displayName.slice(0, 15)}…` : r.displayName,
      ),
    [leaderboard],
  );
  const fullModelTitles = useMemo(() => leaderboard.map((r) => r.displayName), [leaderboard]);

  const costComparisonSeries = useMemo(
    () => [
      {
        id: 'per_solved',
        label: 'Cost / solved task',
        color: 'var(--viz-1)',
        values: leaderboard.map((r) => r.costPerSolvedTaskUsd ?? r.avgCostPerTaskUsd),
      },
      {
        id: 'resolve_90',
        label: 'Est. 90% resolve cost',
        color: 'var(--viz-2)',
        values: leaderboard.map(
          (r) => r.costTo90PctConfidenceUsd ?? r.costPerSolvedTaskUsd ?? r.avgCostPerTaskUsd,
        ),
      },
    ],
    [leaderboard],
  );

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
        label: 'Bad file paths',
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

  const latencyItems = useMemo(
    () =>
      leaderboard.map((r) => ({
        id: r.modelId,
        label: r.displayName,
        subtitle:
          r.avgTtftMs !== null
            ? `First token ${formatLatency(r.avgTtftMs)}`
            : formatTierLabel(r.tier),
        p50: r.p50LatencyMs,
        p95: r.p95LatencyMs,
        p99: r.p99LatencyMs,
        count: r.cleanTrialsCount,
        color: selectedModelId === r.modelId ? 'var(--plot)' : 'var(--viz-1)',
      })),
    [leaderboard, selectedModelId],
  );

  // Built-in Monthly Cost Impact calculation
  const effectiveBaselineModelId =
    impactBaselineModelId && rowByModel.has(impactBaselineModelId)
      ? impactBaselineModelId
      : pickDefaultBaselineModelId(leaderboard, defaultWinnerId);
  const impactBaselineRow = effectiveBaselineModelId
    ? rowByModel.get(effectiveBaselineModelId) ?? null
    : null;
  const monthlyImpact = useMemo(
    () => computeMonthlyImpactEstimate(impactTasksPerMonth, impactBaselineRow, defaultWinnerRow),
    [impactTasksPerMonth, impactBaselineRow, defaultWinnerRow],
  );

  // Failure & hallucination breakdown + 4-dimension Expert Quality Scorecard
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
      { id: 'contract_fabrication', label: 'Contract errors', value: contractErr, color: 'var(--viz-3)' },
      { id: 'test_fail', label: 'Compile / test failures', value: compileOrTestFail, color: 'var(--viz-1)' },
      { id: 'infra_armor', label: 'Gateway / safety blocks', value: infraOrArmor, color: 'var(--viz-0)' },
    ];
    const total = parts.reduce((sum, p) => sum + p.value, 0);
    return { parts, total };
  }, [runDetail?.trials]);

  const qualityScorecard = useMemo(
    () => buildQualityScorecardGroups(leaderboard, runDetail?.trials ?? [], defaultWinnerId),
    [leaderboard, runDetail?.trials, defaultWinnerId],
  );

  // Task-by-task matrix index & per-row winner detection
  const taskMatrix = useMemo(() => {
    if (!runDetail) {
      return {
        trialMap: new Map<string, EvalTrial>(),
        rowWinnerModelByCase: new Map<string, string>(),
      };
    }
    const trialMap = new Map<string, EvalTrial>();
    for (const trial of runDetail.trials) {
      trialMap.set(`${trial.caseId}\u0000${trial.modelId}`, trial);
    }

    const rowWinnerModelByCase = new Map<string, string>();
    for (const evalCase of runDetail.cases) {
      const passing = leaderboard
        .map((m) => trialMap.get(`${evalCase.caseId}\u0000${m.modelId}`))
        .filter(
          (t): t is EvalTrial =>
            t !== undefined && t.status === 'passed' && !t.wasDowngraded,
        );
      if (passing.length === 0) continue;

      if (matrixMode === 'cost') {
        const best = [...passing].sort((a, b) => a.costUsd - b.costUsd || a.latencyMs - b.latencyMs)[0];
        if (best) rowWinnerModelByCase.set(evalCase.caseId, best.modelId);
      } else if (matrixMode === 'speed') {
        const best = [...passing].sort((a, b) => a.latencyMs - b.latencyMs || a.costUsd - b.costUsd)[0];
        if (best) rowWinnerModelByCase.set(evalCase.caseId, best.modelId);
      } else {
        const scoreOf = (t: EvalTrial) =>
          t.compositeScore ?? t.deterministicScore ?? (t.status === 'passed' ? 100 : 0);
        const best = [...passing].sort(
          (a, b) => scoreOf(b) - scoreOf(a) || a.costUsd - b.costUsd,
        )[0];
        if (best) rowWinnerModelByCase.set(evalCase.caseId, best.modelId);
      }
    }

    return { trialMap, rowWinnerModelByCase };
  }, [runDetail, leaderboard, matrixMode]);

  // Filtered & sorted Model comparison rows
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

  const openTrialInspectorForModel = (modelId: string) => {
    if (!runDetail) return;
    const trial = pickTrialForModelInspect(runDetail.trials, modelId);
    if (!trial) return;
    const evalCase = runDetail.cases.find((c) => c.caseId === trial.caseId) ?? null;
    setAuditSelection({ trial, evalCase });
  };

  const handleSelectVolumePreset = (vol: number) => {
    setImpactTasksPerMonth(vol);
    setImpactCustomInput(String(vol));
  };

  const handleCustomVolumeChange = (raw: string) => {
    setImpactCustomInput(raw);
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 1) {
      setImpactTasksPerMonth(Math.min(1_000_000, Math.round(parsed)));
    }
  };

  if (loading && !overview) {
    return (
      <div className="space-y-[18px]" data-testid="model-evaluations-loading">
        <Skeleton className="h-[196px] rounded-2xl" />
        <Grid>
          <Skeleton className="h-[340px] rounded-2xl [--span:7]" />
          <Skeleton className="h-[340px] rounded-2xl [--span:5]" />
        </Grid>
        <Grid>
          <Skeleton className="h-[280px] rounded-2xl [--span:7]" />
          <Skeleton className="h-[280px] rounded-2xl [--span:5]" />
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

  const activeRunStatusMeta = runDetail ? runStatusLabel(runDetail.status) : null;
  const effectiveScorecardTab: ScorecardViewTab =
    failureCauses.total > 0 ? scorecardTab : 'quality';

  return (
    <div className="space-y-[18px] pb-6" data-testid="model-evaluations-view">
      {/* Compact Top Run Bar */}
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
              className="w-full sm:w-[330px]"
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
              {activeRunStatusMeta.label} · {fmtUsdFine(runDetail.totalCostUsd)}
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
                Eval spend cap ({fmtCapCompact(effectiveOverview.evalDefaultMaxBudgetUsd)} /{' '}
                {fmtCapCompact(effectiveOverview.evalHardMaxBudgetUsd)})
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
            Suites ({effectiveOverview.suites.length})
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
              detail="Measure cost per solved task, objective hallucination rate, Pass@1, and code quality through your live gateway before updating fallback routing rules."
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
                    <ArrowRight
                      className="size-3.5 transition-transform group-hover:translate-x-0.5"
                      aria-hidden="true"
                    />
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
                    <ArrowRight
                      className="size-3.5 transition-transform group-hover:translate-x-0.5"
                      aria-hidden="true"
                    />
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
          className={cn('space-y-[18px] transition-opacity duration-200', loadingRun && 'opacity-60')}
        >
          {/* Section 1: 3-Second DecisionHeroCard */}
          {verdict ? (
            <Card
              span={12}
              testId="eval-decision-hero"
              label="Model recommendation"
              className="border-accent-border/80 bg-card"
            >
              {/* Top Header Row */}
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex min-w-0 flex-[1_1_320px] items-start gap-3.5">
                  {defaultWinnerRow ? (
                    <VendorMark
                      provider={defaultWinnerRow.provider}
                      size={36}
                      className="mt-0.5 rounded-xl border-accent-border/80 bg-accent-subtle/60"
                    />
                  ) : (
                    <IconTile icon={Sparkles} tone="blue" size="md" className="mt-0.5" />
                  )}

                  <div className="min-w-0">
                    <p className="text-caption font-medium text-plot">
                      Recommended coding model
                    </p>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2">
                      <h2 className="text-title font-semibold tracking-[-0.025em] text-secondary-ink">
                        {defaultWinnerRow ? defaultWinnerRow.displayName : 'No passing winner yet'}
                      </h2>
                      {heroComparisons?.costSavingsPct && heroComparisons.costSavingsPct > 0 ? (
                        <Chip tone="good" icon={TrendingDown}>
                          {heroComparisons.costSavingsPct}% cheaper / solved task
                        </Chip>
                      ) : null}
                      <Chip tone="plain">
                        {runDetail.judgeMode === 'expert_blind'
                          ? 'Blind expert audit'
                          : 'Automated checks'}
                      </Chip>
                    </div>
                    {distilledSummary.short ? (
                      <p
                        data-testid="eval-hero-summary"
                        className="mt-1.5 text-body text-mid"
                      >
                        {distilledSummary.short}
                      </p>
                    ) : null}
                  </div>
                </div>

                {canManageRouting && defaultWinnerRow ? (
                  <div className="flex shrink-0 items-center">
                    <button
                      type="button"
                      data-testid="btn-handoff-routing"
                      title="Pre-fills budget auto-downgrade fallback in Routing & fallbacks"
                      onClick={() =>
                        navigateToRoutingHandoff(
                          defaultWinnerRow.modelId,
                          escalationRow?.modelId ?? null,
                        )
                      }
                      className="ledger-btn-primary"
                    >
                      <ArrowRightLeft className="size-3.5" aria-hidden="true" />
                      Set as fallback target
                    </button>
                  </div>
                ) : null}
              </div>

              {/* 3 Visual Comparison Proof Tiles */}
              {defaultWinnerRow && heroComparisons ? (
                <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
                  {/* Tile 1: Cost per solved task */}
                  <div
                    data-testid="hero-proof-cost"
                    className="rounded-xl border border-line bg-paper/70 px-4 py-3.5 transition-colors hover:border-line-strong"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-small font-medium text-mid">
                        <Coins className="size-3.5 shrink-0 text-plot" aria-hidden="true" />
                        Cost per solved task
                      </span>
                      {heroComparisons.costSavingsPct && heroComparisons.costSavingsPct > 0 ? (
                        <Chip tone="good">−{heroComparisons.costSavingsPct}%</Chip>
                      ) : null}
                    </div>
                    <p className="mt-1 text-display font-semibold tracking-[-0.025em] whitespace-nowrap text-secondary-ink">
                      <CountUp
                        value={heroComparisons.winnerCost}
                        format={(v) => fmtUsdFine(v)}
                        display={fmtUsdFine(defaultWinnerRow.costPerSolvedTaskUsd)}
                      />
                    </p>
                    {heroComparisons.highestCostRow &&
                    heroComparisons.highestCost !== null &&
                    heroComparisons.highestCost > 0 ? (
                      <div className="mt-2.5 space-y-1.5">
                        <div className="space-y-1">
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-well">
                            <span
                              style={{
                                width: `${Math.max(
                                  10,
                                  Math.min(
                                    100,
                                    Math.round(
                                      (heroComparisons.winnerCost /
                                        Math.max(
                                          heroComparisons.highestCost,
                                          heroComparisons.winnerCost,
                                        )) *
                                        100,
                                    ),
                                  ),
                                )}%`,
                                background: 'var(--good-fill)',
                              }}
                              className="anim-grow-x block h-full rounded-full transition-[width] duration-300"
                            />
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-well">
                            <span
                              style={{ width: '100%', background: 'var(--viz-0)' }}
                              className="anim-grow-x block h-full rounded-full"
                            />
                          </div>
                        </div>
                        <p className="truncate text-caption text-muted">
                          vs{' '}
                          <span className="font-mono-tabular font-medium text-mid">
                            {fmtUsdFine(heroComparisons.highestCost)}
                          </span>{' '}
                          on {heroComparisons.highestCostRow.displayName}
                        </p>
                      </div>
                    ) : (
                      <p className="mt-2 text-caption text-muted">
                        Avg {fmtUsdFine(defaultWinnerRow.avgCostPerTaskUsd)} per attempt
                      </p>
                    )}
                  </div>

                  {/* Tile 2: Reliability & safety */}
                  <div
                    data-testid="hero-proof-reliability"
                    className="rounded-xl border border-line bg-paper/70 px-4 py-3.5 transition-colors hover:border-line-strong"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-small font-medium text-mid">
                        <ShieldCheck className="size-3.5 shrink-0 text-good" aria-hidden="true" />
                        Reliability & safety
                      </span>
                      {rowHallucinationTotal(defaultWinnerRow) === 0 ? (
                        <Chip tone="good">0% hallucinations</Chip>
                      ) : (
                        <Chip
                          tone={defaultWinnerRow.hallucinationRate > 0.25 ? 'bad' : 'warn'}
                        >
                          {pluralize(rowHallucinationTotal(defaultWinnerRow), 'finding')}
                        </Chip>
                      )}
                    </div>
                    <p className="mt-1 text-display font-semibold tracking-[-0.025em] whitespace-nowrap text-secondary-ink">
                      <CountUp
                        value={Math.round(defaultWinnerRow.passRate * 100)}
                        format={(v) => `${Math.round(v)}% pass`}
                        display={`${Math.round(defaultWinnerRow.passRate * 100)}% pass`}
                      />
                    </p>
                    <div className="mt-2.5 space-y-1.5">
                      <div className="h-2 w-full overflow-hidden rounded-full bg-well">
                        <span
                          style={{
                            width: `${Math.max(
                              defaultWinnerRow.passRate > 0 ? 8 : 0,
                              Math.round(defaultWinnerRow.passRate * 100),
                            )}%`,
                            background:
                              defaultWinnerRow.passRate >= 0.8
                                ? 'var(--good-fill)'
                                : 'var(--warn-fill)',
                          }}
                          className="anim-grow-x block h-full rounded-full transition-[width] duration-300"
                        />
                      </div>
                      <p className="text-caption text-muted">
                        <span className="font-mono-tabular font-medium text-mid">
                          {defaultWinnerRow.passedCount}/{defaultWinnerRow.cleanTrialsCount}
                        </span>{' '}
                        tasks solved
                      </p>
                    </div>
                  </div>

                  {/* Tile 3: Task speed (p95) */}
                  <div
                    data-testid="hero-proof-speed"
                    className="rounded-xl border border-line bg-paper/70 px-4 py-3.5 transition-colors hover:border-line-strong"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-small font-medium text-mid">
                        <Gauge className="size-3.5 shrink-0 text-plot" aria-hidden="true" />
                        Task speed (p95)
                      </span>
                      {heroComparisons.speedFasterPct &&
                      heroComparisons.speedFasterPct > 0 &&
                      heroComparisons.speedCompareRow ? (
                        <Chip tone="good">{heroComparisons.speedFasterPct}% faster</Chip>
                      ) : (
                        <Chip tone="plain">p50 {formatLatency(defaultWinnerRow.p50LatencyMs)}</Chip>
                      )}
                    </div>
                    <p className="mt-1 text-display font-semibold tracking-[-0.025em] whitespace-nowrap text-secondary-ink">
                      <CountUp
                        value={defaultWinnerRow.p95LatencyMs}
                        format={(v) => formatLatency(v)}
                        display={formatLatency(defaultWinnerRow.p95LatencyMs)}
                      />
                    </p>
                    {heroComparisons.speedCompareRow &&
                    heroComparisons.speedCompareRow.p95LatencyMs > 0 ? (
                      <div className="mt-2.5 space-y-1.5">
                        <div className="space-y-1">
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-well">
                            <span
                              style={{
                                width: `${Math.max(
                                  10,
                                  Math.min(
                                    100,
                                    Math.round(
                                      (defaultWinnerRow.p95LatencyMs /
                                        Math.max(
                                          heroComparisons.speedCompareRow.p95LatencyMs,
                                          defaultWinnerRow.p95LatencyMs,
                                        )) *
                                        100,
                                    ),
                                  ),
                                )}%`,
                                background: 'var(--viz-1)',
                              }}
                              className="anim-grow-x block h-full rounded-full transition-[width] duration-300"
                            />
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-well">
                            <span
                              style={{
                                width: `${Math.max(
                                  10,
                                  Math.min(
                                    100,
                                    Math.round(
                                      (heroComparisons.speedCompareRow.p95LatencyMs /
                                        Math.max(
                                          heroComparisons.speedCompareRow.p95LatencyMs,
                                          defaultWinnerRow.p95LatencyMs,
                                        )) *
                                        100,
                                    ),
                                  ),
                                )}%`,
                                background: 'var(--viz-0)',
                              }}
                              className="anim-grow-x block h-full rounded-full"
                            />
                          </div>
                        </div>
                        <p className="truncate text-caption text-muted">
                          {heroComparisons.speedFasterPct && heroComparisons.speedFasterPct > 0 ? (
                            <>
                              {heroComparisons.speedFasterPct}% faster than{' '}
                              {heroComparisons.speedCompareRow.displayName}
                            </>
                          ) : (
                            <>
                              p50 {formatLatency(defaultWinnerRow.p50LatencyMs)} · vs{' '}
                              {formatLatency(heroComparisons.speedCompareRow.p95LatencyMs)}
                            </>
                          )}
                        </p>
                      </div>
                    ) : (
                      <p className="mt-2 text-caption text-muted">
                        p50 {formatLatency(defaultWinnerRow.p50LatencyMs)}
                      </p>
                    )}
                  </div>
                </div>
              ) : null}

              {/* Compact Footer Strip */}
              <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-caption text-muted">
                <div className="flex flex-wrap items-center gap-2.5">
                  <span>
                    {pluralize(runDetail.cases.length, 'task')} ·{' '}
                    {pluralize(leaderboard.length, 'model')} compared
                  </span>
                  {escalationRow &&
                  defaultWinnerRow &&
                  escalationRow.modelId !== defaultWinnerRow.modelId ? (
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-paper px-2.5 py-0.5 text-caption text-ink">
                      <VendorMark provider={escalationRow.provider} size={16} />
                      <span>Escalation tier:</span>
                      <strong className="font-semibold">{escalationRow.displayName}</strong>
                    </span>
                  ) : null}
                </div>

                {methodNotes.length > 0 ? (
                  <button
                    type="button"
                    data-testid="btn-toggle-method-notes"
                    aria-expanded={methodNotesOpen}
                    onClick={() => setMethodNotesOpen((open) => !open)}
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-caption font-medium text-mid transition-colors hover:bg-well hover:text-ink"
                  >
                    <AlertCircle className="size-3.5 text-muted" aria-hidden="true" />
                    Method notes ({methodNotes.length})
                    <ChevronDown
                      className={cn(
                        'size-3.5 transition-transform duration-200',
                        methodNotesOpen && 'rotate-180',
                      )}
                      aria-hidden="true"
                    />
                  </button>
                ) : null}
              </div>

              {/* Collapsible Method Notes (hidden by default) */}
              {methodNotesOpen && methodNotes.length > 0 ? (
                <div
                  data-testid="eval-method-notes-panel"
                  className="anim-fade mt-3 rounded-xl border border-line bg-paper/80 px-4 py-3"
                >
                  <ul className="space-y-1.5 text-small text-mid">
                    {methodNotes.map((note) => (
                      <li key={note.id} className="flex items-start gap-2">
                        {note.kind === 'caveat' ? (
                          <AlertTriangle
                            className="mt-0.5 size-3.5 shrink-0 text-warn"
                            aria-hidden="true"
                          />
                        ) : (
                          <Sparkles
                            className="mt-0.5 size-3.5 shrink-0 text-plot"
                            aria-hidden="true"
                          />
                        )}
                        <span>{note.text}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </Card>
          ) : null}

          {/* Section 2: Smart-Default Visual Comparison Row */}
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
                  ? `**${defaultWinnerRow.displayName}** leads value at ${fmtUsdFine(defaultWinnerRow.costPerSolvedTaskUsd)}/solved task.`
                  : 'Select a model bubble to highlight it across charts and tables.'
              }
              info="Top-left models deliver the highest quality per dollar. Bubble size reflects average tokens per task. Click a bubble to cross-filter."
              action={
                <div className="flex flex-wrap items-center gap-2">
                  {selectedModelId ? (
                    <button
                      type="button"
                      data-testid="btn-clear-model-highlight"
                      onClick={() => setSelectedModelId(null)}
                      className="inline-flex items-center gap-1 rounded-full bg-accent-subtle px-2.5 py-0.5 text-caption font-semibold text-plot hover:bg-blue-1"
                    >
                      {rowByModel.get(selectedModelId)?.displayName ?? selectedModelId}
                      <X className="size-3" aria-hidden="true" />
                    </button>
                  ) : null}
                  <Segmented
                    label="Scatter vertical metric"
                    testId="eval-scatter-metric-toggle"
                    value={scatterMetric}
                    onChange={setScatterMetric}
                    options={[
                      { id: 'quality', label: 'Quality score', testId: 'eval-scatter-quality' },
                      { id: 'pass_rate', label: 'Pass@1', testId: 'eval-scatter-pass' },
                    ]}
                  />
                </div>
              }
            >
              <QuadrantScatterChart
                label={
                  scatterMetric === 'quality'
                    ? 'Cost per solved task versus composite quality score'
                    : 'Cost per solved task versus coding Pass@1 rate'
                }
                points={scatterPoints}
                xLabel="Cost per solved task (USD)"
                yLabel={scatterMetric === 'quality' ? 'Quality score (0–100)' : 'Pass@1 (%)'}
                xFormat={(v) => fmtUsdFine(v)}
                yFormat={(v) =>
                  scatterMetric === 'quality' ? `${Math.round(v)}` : `${Math.round(v)}%`
                }
                yMin={0}
                yMax={100}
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
                height={304}
              />
            </Card>

            <Card
              span={5}
              wide
              icon={Coins}
              tone="blue"
              title="Cost, speed & safety"
              testId="eval-secondary-charts-card"
              action={
                <Segmented
                  label="Comparison metric view"
                  testId="eval-comparison-tabs"
                  value={comparisonTab}
                  onChange={setComparisonTab}
                  options={[
                    { id: 'cost', label: 'Cost', testId: 'eval-tab-cost' },
                    { id: 'latency', label: 'Speed', testId: 'eval-tab-latency' },
                    {
                      id: 'hallucinations',
                      label:
                        totalHallucinations > 0
                          ? `Hallucinations (${totalHallucinations})`
                          : 'Hallucinations',
                      testId: 'eval-tab-hallucinations',
                    },
                  ]}
                />
              }
            >
              {comparisonTab === 'cost' ? (
                <div className="space-y-3" data-testid="eval-chart-true-cost">
                  <Legend
                    items={costComparisonSeries.map((s) => ({
                      label: s.label,
                      color: s.color,
                    }))}
                  />
                  <ColumnChart
                    label="Cost per solved task versus estimated 90% resolve cost"
                    x={shortModelLabels}
                    titles={fullModelTitles}
                    series={costComparisonSeries}
                    format={(v) => fmtUsdFine(v)}
                    height={254}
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
              ) : comparisonTab === 'latency' ? (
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
              ) : totalHallucinations > 0 ? (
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
                    height={254}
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
                <div
                  data-testid="eval-groundedness-scorecard"
                  className="flex flex-1 flex-col justify-between gap-4 py-1"
                >
                  <div className="grid grid-cols-2 gap-2.5">
                    {[
                      { id: 'pkg', label: 'Fabricated packages' },
                      { id: 'api', label: 'Invented APIs' },
                      { id: 'path', label: 'Bad file paths' },
                      { id: 'contract', label: 'Contract errors' },
                    ].map((item) => (
                      <div
                        key={item.id}
                        className="rounded-xl border border-status-healthy-border bg-good-soft/55 px-3.5 py-3"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-mono-tabular text-title font-semibold text-good">
                            0
                          </span>
                          <CheckCircle2 className="size-4 text-good" aria-hidden="true" />
                        </div>
                        <p className="mt-1 text-small font-medium text-ink">{item.label}</p>
                      </div>
                    ))}
                  </div>
                  <p className="text-caption text-muted">
                    All {totalCleanTrials} completed {totalCleanTrials === 1 ? 'trial' : 'trials'}{' '}
                    verified clean across compiler, import, and workspace checks.
                  </p>
                </div>
              )}
            </Card>
          </Grid>

          {/* Section 3: Built-In Decision Proof Row */}
          <Grid>
            <Card
              span={7}
              wide
              icon={Calculator}
              tone="good"
              title="Monthly cost impact"
              testId="eval-impact-calculator"
              finding="Projected spend using this run's verified cost per solved task."
            >
              {monthlyImpact && defaultWinnerRow && impactBaselineRow ? (
                <div className="flex flex-1 flex-col gap-5">
                  {/* Compact Controls Row */}
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <div
                        role="group"
                        aria-label="Monthly coding task volume"
                        className="inline-flex rounded-[10px] bg-well p-[3px]"
                      >
                        {IMPACT_VOLUME_PRESETS.map((vol) => {
                          const active = impactTasksPerMonth === vol;
                          return (
                            <button
                              key={vol}
                              type="button"
                              aria-pressed={active}
                              data-testid={`eval-impact-vol-${vol}`}
                              onClick={() => handleSelectVolumePreset(vol)}
                              className={cn(
                                'min-h-7 rounded-[7px] px-2.5 font-mono-tabular text-small font-medium transition-colors',
                                active
                                  ? 'bg-card text-ink shadow-[0_1px_2px_rgb(16_24_40/0.14)] dark:bg-line-strong'
                                  : 'text-mid hover:text-ink',
                              )}
                            >
                              {vol.toLocaleString('en-US')}
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="number"
                          min={1}
                          max={1000000}
                          step={100}
                          aria-label="Custom monthly coding tasks"
                          data-testid="eval-impact-vol-custom"
                          value={impactCustomInput}
                          onChange={(e) => handleCustomVolumeChange(e.target.value)}
                          className="ledger-input !w-[86px] !py-1 font-mono-tabular"
                        />
                        <span className="text-caption text-muted">tasks / mo</span>
                      </div>
                    </div>

                    {leaderboard.length > 1 ? (
                      <div className="flex items-center gap-2">
                        <label
                          htmlFor="eval-impact-baseline"
                          className="text-caption font-medium text-muted"
                        >
                          Compare against:
                        </label>
                        <select
                          id="eval-impact-baseline"
                          data-testid="eval-impact-baseline-select"
                          value={impactBaselineRow.modelId}
                          onChange={(e) => setImpactBaselineModelId(e.target.value)}
                          className="ledger-input !w-auto max-w-[200px] !py-1"
                        >
                          {leaderboard.map((m) => (
                            <option key={m.modelId} value={m.modelId}>
                              {m.displayName}
                            </option>
                          ))}
                        </select>
                      </div>
                    ) : null}
                  </div>

                  {/* Two Sleek Animated Comparison Bars */}
                  <div className="space-y-3">
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-small">
                        <span className="flex items-center gap-2 font-medium text-ink">
                          <VendorMark provider={impactBaselineRow.provider} size={20} />
                          <span>{impactBaselineRow.displayName}</span>
                          <span className="font-mono-tabular text-caption text-muted">
                            {fmtUsdFine(monthlyImpact.baselineUnitCostUsd)}/task
                          </span>
                        </span>
                        <span
                          data-testid="eval-impact-baseline-monthly"
                          className="font-mono-tabular font-semibold text-secondary-ink"
                        >
                          {fmtMonthlyUsd(monthlyImpact.baselineMonthlyUsd)}/mo
                        </span>
                      </div>
                      <div className="h-3 w-full overflow-hidden rounded-full bg-well">
                        <span
                          style={{
                            width: `${monthlyImpact.baselineBarWidthPct}%`,
                            background: 'var(--viz-0)',
                          }}
                          className="anim-grow-x block h-full rounded-full transition-[width] duration-300 ease-smooth"
                        />
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-small">
                        <span className="flex items-center gap-2 font-medium text-ink">
                          <VendorMark provider={defaultWinnerRow.provider} size={20} />
                          <span>{defaultWinnerRow.displayName}</span>
                          <Chip tone="good">Recommended</Chip>
                          <span className="font-mono-tabular text-caption text-muted">
                            {fmtUsdFine(monthlyImpact.recommendedUnitCostUsd)}/task
                          </span>
                        </span>
                        <span
                          data-testid="eval-impact-recommended-monthly"
                          className="font-mono-tabular font-semibold text-plot"
                        >
                          {fmtMonthlyUsd(monthlyImpact.recommendedMonthlyUsd)}/mo
                        </span>
                      </div>
                      <div className="h-3 w-full overflow-hidden rounded-full bg-well">
                        <span
                          style={{
                            width: `${monthlyImpact.recommendedBarWidthPct}%`,
                            background: 'var(--viz-1)',
                          }}
                          className="anim-grow-x block h-full rounded-full transition-[width] duration-300 ease-smooth"
                        />
                      </div>
                    </div>
                  </div>

                  {/* Prominent KPI Payoff Pair */}
                  <div className="mt-auto grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div
                      data-testid="eval-impact-monthly-savings"
                      className="rounded-xl border border-status-healthy-border bg-good-soft/50 px-4 py-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-caption font-medium text-mid">
                          Est. monthly savings
                        </span>
                        {monthlyImpact.savingsPct > 0 ? (
                          <Chip tone="good">{monthlyImpact.savingsPct}% lower</Chip>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-title font-semibold tracking-[-0.02em] text-good">
                        <CountUp
                          value={monthlyImpact.monthlySavingsUsd}
                          format={(v) => `${fmtMonthlyUsd(v)}/mo`}
                          display={`${fmtMonthlyUsd(monthlyImpact.monthlySavingsUsd)}/mo`}
                        />
                      </p>
                    </div>

                    <div
                      data-testid="eval-impact-annual-savings"
                      className="rounded-xl border border-line bg-paper/70 px-4 py-3"
                    >
                      <span className="text-caption font-medium text-mid">
                        Est. annual savings
                      </span>
                      <p className="mt-0.5 text-title font-semibold tracking-[-0.02em] text-secondary-ink">
                        <CountUp
                          value={monthlyImpact.annualSavingsUsd}
                          format={(v) => `${fmtMonthlyUsd(v)}/yr`}
                          display={`${fmtMonthlyUsd(monthlyImpact.annualSavingsUsd)}/yr`}
                        />
                      </p>
                      <p className="text-caption text-muted">
                        At {monthlyImpact.tasksPerMonth.toLocaleString('en-US')} tasks / mo
                      </p>
                    </div>
                  </div>
                </div>
              ) : (
                <EmptyArt
                  size="sm"
                  scene="chart"
                  title="No cost baseline yet"
                  detail="Complete at least one trial to project monthly spend impact."
                />
              )}
            </Card>

            <Card
              span={5}
              wide
              icon={Award}
              tone="blue"
              title="Expert quality scorecard"
              testId="eval-quality-scorecard"
              action={
                failureCauses.total > 0 ? (
                  <Segmented
                    label="Scorecard view"
                    testId="eval-scorecard-view-toggle"
                    value={effectiveScorecardTab}
                    onChange={setScorecardTab}
                    options={[
                      { id: 'quality', label: 'Quality', testId: 'eval-scorecard-tab-quality' },
                      {
                        id: 'findings',
                        label: `Findings (${failureCauses.total})`,
                        testId: 'eval-scorecard-tab-findings',
                      },
                    ]}
                  />
                ) : null
              }
            >
              {effectiveScorecardTab === 'findings' && failureCauses.total > 0 ? (
                <div className="flex flex-1 flex-col justify-center" data-testid="eval-scorecard-findings">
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
                </div>
              ) : (
                <div className="flex flex-1 flex-col justify-between gap-3.5" data-testid="eval-scorecard-dimensions">
                  {/* Compact Model Legend */}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    {qualityScorecard.legend.map((m) => {
                      const dimmed = selectedModelId !== null && selectedModelId !== m.modelId;
                      return (
                        <button
                          key={m.modelId}
                          type="button"
                          onClick={() =>
                            setSelectedModelId((prev) => (prev === m.modelId ? null : m.modelId))
                          }
                          className={cn(
                            'inline-flex items-center gap-1.5 rounded-lg px-1.5 py-0.5 text-caption font-medium text-ink transition-opacity hover:bg-well',
                            dimmed && 'opacity-40',
                          )}
                        >
                          <span
                            aria-hidden="true"
                            style={{ background: m.color }}
                            className="size-2 shrink-0 rounded-full"
                          />
                          <VendorMark provider={m.provider} size={16} />
                          <span className="truncate">{m.displayName}</span>
                        </button>
                      );
                    })}
                  </div>

                  {/* 4 Visual Dimension Bar Groups */}
                  <div className="space-y-3">
                    {qualityScorecard.groups.map((group) => (
                      <div key={group.id} className="space-y-1.5">
                        <div className="flex items-center justify-between text-caption">
                          <span className="font-semibold text-secondary-ink">{group.label}</span>
                          <span className="text-muted">out of 100</span>
                        </div>
                        <div className="space-y-1">
                          {group.models.map((m, idx) => {
                            const dimmed =
                              selectedModelId !== null && selectedModelId !== m.modelId;
                            return (
                              <div
                                key={`${group.id}-${m.modelId}`}
                                title={`${m.displayName} — ${group.label}: ${m.score}/100`}
                                className={cn(
                                  'flex items-center gap-2 transition-opacity duration-200',
                                  dimmed && 'opacity-35',
                                )}
                              >
                                <div className="h-2 flex-1 overflow-hidden rounded-full bg-well">
                                  <span
                                    style={
                                      {
                                        width: `${Math.max(m.score > 0 ? 4 : 0, m.score)}%`,
                                        background: m.color,
                                        '--d': `${idx * 45}ms`,
                                      } as CSSProperties
                                    }
                                    className="anim-grow-x block h-full rounded-full transition-[width] duration-300"
                                  />
                                </div>
                                <span className="w-7 shrink-0 text-right font-mono-tabular text-caption font-semibold text-ink">
                                  {m.score}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>

                  <p className="text-caption text-muted">
                    {qualityScorecard.mode === 'expert'
                      ? 'Blind expert rubric averages across clean trials.'
                      : 'Automated compiler, test, and import verification scores.'}
                  </p>
                </div>
              )}
            </Card>
          </Grid>

          {/* Section 4: Interactive Task-by-Task Results */}
          <Card
            span={12}
            flush
            icon={Grid2x2}
            tone="blue"
            title="Task-by-task results"
            testId="eval-matrix-card"
            finding="Click any result cell to inspect the code diff, verifier checks, and gateway trace."
            action={
              <Segmented
                label="Task result display mode"
                testId="eval-matrix-mode-toggle"
                value={matrixMode}
                onChange={setMatrixMode}
                options={[
                  { id: 'cost', label: 'Cost', testId: 'eval-matrix-mode-cost' },
                  { id: 'speed', label: 'Speed', testId: 'eval-matrix-mode-speed' },
                  { id: 'score', label: 'Score', testId: 'eval-matrix-mode-score' },
                ]}
              />
            }
          >
            <div className="overflow-x-auto">
              <table
                className="data-table min-w-[680px]"
                aria-label="Task-by-task model evaluation results"
                data-testid="eval-task-matrix-table"
              >
                <thead>
                  <tr>
                    <Th className="w-[40%] min-w-[260px]">Task</Th>
                    {leaderboard.map((m) => (
                      <Th key={m.modelId} align="right">
                        <div className="inline-flex flex-col items-end">
                          <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
                            <VendorMark provider={m.provider} size={18} />
                            <span>{m.displayName}</span>
                          </span>
                          <span className="font-mono-tabular text-caption text-muted">
                            {matrixMode === 'cost'
                              ? `${fmtUsdFine(m.costPerSolvedTaskUsd)}/solved`
                              : matrixMode === 'speed'
                                ? `p95 ${formatLatency(m.p95LatencyMs)}`
                                : `${fmtPct(m.passRate)} pass`}
                          </span>
                        </div>
                      </Th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {runDetail.cases.map((evalCase) => {
                    const winnerModelId = taskMatrix.rowWinnerModelByCase.get(evalCase.caseId);
                    const sourceTag = sourceTagForCase(evalCase, runDetail.suite?.sourceMode);
                    return (
                      <tr key={evalCase.caseId}>
                        <td className="align-middle">
                          <p className="font-medium text-ink">{evalCase.title}</p>
                          <p className="mt-0.5 text-caption text-muted">
                            {sourceTag} · {formatLanguageLabel(evalCase.language)}
                          </p>
                        </td>
                        {leaderboard.map((m) => {
                          const trial = taskMatrix.trialMap.get(
                            `${evalCase.caseId}\u0000${m.modelId}`,
                          );
                          if (!trial || trial.status === 'pending' || trial.status === 'skipped') {
                            return (
                              <td key={m.modelId} className="text-right text-caption text-muted">
                                —
                              </td>
                            );
                          }
                          const isPassed = trial.status === 'passed';
                          const isError = trial.status === 'error';
                          const isWinner = winnerModelId === m.modelId && leaderboard.length > 1;
                          const isDimmed =
                            selectedModelId !== null && selectedModelId !== m.modelId;
                          const scoreVal = Math.round(
                            trial.compositeScore ??
                              trial.deterministicScore ??
                              (isPassed ? 100 : 0),
                          );
                          const primaryValue =
                            matrixMode === 'cost'
                              ? fmtUsdFine(trial.costUsd)
                              : matrixMode === 'speed'
                                ? formatLatency(trial.latencyMs)
                                : `${scoreVal}`;

                          return (
                            <td key={m.modelId} className="text-right">
                              <button
                                type="button"
                                data-testid={`eval-matrix-cell-${evalCase.caseId}-${m.modelId}`}
                                aria-label={`Inspect ${m.displayName} on ${evalCase.title}: ${trial.status}, ${primaryValue}`}
                                onClick={() => setAuditSelection({ trial, evalCase })}
                                className={cn(
                                  'inline-flex min-w-[112px] items-center justify-end gap-1.5 rounded-xl border px-3 py-2 font-mono-tabular text-small font-semibold transition-[border-color,background-color,box-shadow,opacity] duration-150',
                                  isPassed && isWinner
                                    ? 'border-status-healthy-border bg-good-soft/65 text-good hover:border-good'
                                    : isPassed
                                      ? 'border-line bg-paper text-ink hover:border-plot hover:bg-accent-subtle/40'
                                      : isError
                                        ? 'border-status-blocked-border bg-bad-soft/65 text-bad hover:border-bad'
                                        : 'border-status-alert-border bg-warn-soft/65 text-warn hover:border-warn',
                                  isDimmed && 'opacity-40',
                                )}
                              >
                                {isPassed ? (
                                  <Check className="size-3.5 shrink-0" strokeWidth={2.25} aria-hidden="true" />
                                ) : isError ? (
                                  <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                                ) : (
                                  <X className="size-3.5 shrink-0" strokeWidth={2.25} aria-hidden="true" />
                                )}
                                <span>{primaryValue}</span>
                                {trial.hallucinationCount > 0 ? (
                                  <span className="ml-0.5 rounded-full bg-bad-soft px-1.5 py-0.5 text-caption font-semibold text-bad">
                                    {trial.hallucinationCount} hal
                                  </span>
                                ) : null}
                              </button>
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-[18px] py-2.5 text-caption text-muted">
              <div className="flex flex-wrap items-center gap-3.5">
                <span className="inline-flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="size-2 rounded-full"
                    style={{ background: 'var(--good-fill)' }}
                  />
                  Best passing cell per task
                </span>
                <span className="inline-flex items-center gap-1">
                  <Check className="size-3 text-good" aria-hidden="true" />
                  Passed
                </span>
                <span className="inline-flex items-center gap-1">
                  <X className="size-3 text-warn" aria-hidden="true" />
                  Failed
                </span>
              </div>
              <span>Select any cell to open full trial audit</span>
            </div>
          </Card>

          {/* Section 5: Clean Model Comparison Table */}
          <Card
            span={12}
            flush
            icon={Layers}
            tone="blue"
            title="Model comparison"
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
                  label="Sort models"
                  testId="eval-leaderboard-sort"
                  value={sortBy}
                  onChange={(next) => setSortBy(next as LeaderboardSortKey)}
                  defaultValue="value"
                  options={[
                    { value: 'value', label: 'Sort: Best value' },
                    { value: 'hallucination', label: 'Sort: Lowest hallucinations' },
                    { value: 'pass_rate', label: 'Sort: Highest pass rate' },
                    { value: 'fastest', label: 'Sort: Fastest p95' },
                  ]}
                />
              </FilterBar>
            }
          >
            <Table
              bare
              label="Model evaluation comparison table"
              minWidth={760}
              testId="eval-leaderboard-table"
            >
              <thead>
                <tr>
                  <Th>Model</Th>
                  <Th align="right">Pass rate</Th>
                  <Th align="right">Hallucinations</Th>
                  <Th align="right">Cost / solved</Th>
                  <Th align="right">Speed (p95)</Th>
                  <Th align="right">Tokens & cache</Th>
                  <Th align="right">Expert score</Th>
                  <Th align="right">Audit</Th>
                </tr>
              </thead>
              <tbody>
                {filteredLeaderboard.map((row) => {
                  const avgTotalTokens = Math.round(row.avgInputTokens + row.avgOutputTokens);
                  const isSelected = selectedModelId === row.modelId;
                  const isRecommended = defaultWinnerId === row.modelId;
                  const findingsCount = rowHallucinationTotal(row);
                  const hasTrial = runDetail.trials.some((t) => t.modelId === row.modelId);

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
                            <div className="flex flex-wrap items-center gap-1.5">
                              <p className="font-semibold whitespace-nowrap text-ink">
                                {row.displayName}
                              </p>
                              {isRecommended ? <Chip tone="good">Recommended</Chip> : null}
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-1 text-caption text-muted">
                              <span>{formatProviderLabel(row.provider)}</span>
                              <span>·</span>
                              <span>{formatTierLabel(row.tier)}</span>
                              {row.downgradedTrialsCount > 0 ? (
                                <Chip tone="warn">{row.downgradedTrialsCount} downgraded</Chip>
                              ) : null}
                              {row.errorTrialsCount > 0 ? (
                                <Chip tone="bad">{row.errorTrialsCount} err</Chip>
                              ) : null}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td
                        className="whitespace-nowrap text-right font-mono-tabular"
                        title={`95% Wilson CI: ${fmtCi(row.passRateCi95)}`}
                      >
                        <span className="block font-semibold text-ink">
                          {fmtPct(row.passRate)}
                        </span>
                        <span className="block text-caption text-muted">
                          {row.passedCount}/{row.cleanTrialsCount} solved
                        </span>
                      </td>
                      <td
                        className="whitespace-nowrap text-right font-mono-tabular"
                        title={`95% Wilson CI: ${fmtCi(row.hallucinationRateCi95)}`}
                      >
                        <span
                          className={cn(
                            'block font-semibold',
                            findingsCount === 0
                              ? 'text-good'
                              : row.hallucinationRate > 0.25
                                ? 'text-bad'
                                : 'text-ink',
                          )}
                        >
                          {fmtPct(row.hallucinationRate)}
                        </span>
                        <span className="block text-caption text-muted">
                          {pluralize(findingsCount, 'finding')}
                        </span>
                      </td>
                      <td className="whitespace-nowrap text-right font-mono-tabular">
                        <span className="block font-semibold text-secondary-ink">
                          {fmtUsdFine(row.costPerSolvedTaskUsd)}
                        </span>
                        <span className="block text-caption text-muted">
                          90%: {fmtUsdFine(row.costTo90PctConfidenceUsd)}
                        </span>
                      </td>
                      <td className="whitespace-nowrap text-right font-mono-tabular">
                        <span className="block font-semibold text-ink">
                          {formatLatency(row.p95LatencyMs)}
                        </span>
                        <span className="block text-caption text-muted">
                          p50 {formatLatency(row.p50LatencyMs)}
                        </span>
                      </td>
                      <td className="whitespace-nowrap text-right font-mono-tabular">
                        <span className="block text-ink">{formatTokens(avgTotalTokens)}</span>
                        <span className="block text-caption text-muted">
                          {Math.round(row.cacheHitRate * 100)}% cached
                        </span>
                      </td>
                      <td className="whitespace-nowrap text-right font-mono-tabular">
                        <span className="block font-semibold text-secondary-ink">
                          {row.avgJudgeScore !== null
                            ? `${row.avgJudgeScore.toFixed(0)}/100`
                            : `${row.avgDeterministicScore.toFixed(0)}/100`}
                        </span>
                        <span className="block text-caption text-muted">
                          {row.avgJudgeScore !== null ? 'Blind judge' : 'Automated'}
                        </span>
                      </td>
                      <td className="text-right whitespace-nowrap">
                        <button
                          type="button"
                          data-testid={`btn-row-inspect-${row.modelId}`}
                          disabled={!hasTrial}
                          onClick={() => openTrialInspectorForModel(row.modelId)}
                          className="ledger-btn-secondary ledger-btn-sm"
                        >
                          <Eye className="size-3.5 text-plot" aria-hidden="true" />
                          Inspect
                        </button>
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
          syncedRunIdRef.current = detail.runId;
          applySmartDefaultsForRun(detail);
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
