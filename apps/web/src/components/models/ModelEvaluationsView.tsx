import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { FolderKanban, GitCompareArrows, ListChecks, Play, RotateCcw, Route, X } from 'lucide-react';
import {
  EVAL_DEFAULT_MAX_BUDGET_USD,
  EVAL_GATE_CHECKS,
  EVAL_HARD_MAX_BUDGET_USD,
  isStopTask,
  isTestedCase,
  settingKey,
  type EvalRunDetail,
  type EvalSetting,
  type EvalTaskSet,
  type ModelCatalogEntry,
} from '@agy/shared';
import {
  caseFilesOmitted,
  listEvalSuites,
  suiteNeedsFullCases,
  type EvalOverviewApiResponse,
} from '../../api/evals';
import { useRouter } from '../../router';
import { useDisplayCurrency, useSession } from '../../session';
import { cn } from '../../utils/cn';
import { pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { Legend } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { LoadError, Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import { EvalRunLauncherDrawer } from './EvalRunLauncherDrawer';
import { EvalTrialAuditDrawer, type AuditStart } from './EvalTrialAuditDrawer';
import { AnswerCard } from './evaluations/AnswerCard';
import { EffortGridCard } from './evaluations/EffortGridCard';
import { FailureCostCard, hasFailureCost } from './evaluations/FailureCostCard';
import { FailuresCard } from './evaluations/FailuresCard';
import { RecheckNote } from './evaluations/RecheckNote';
import { RunBar } from './evaluations/RunBar';
import { FirstRun, NothingFinished, RunEnded, RunProgress, RunnerMissing } from './evaluations/RunStates';
import { SafetyCard } from './evaluations/SafetyCard';
import { SettingToggles } from './evaluations/SettingToggles';
import { SettingsTable } from './evaluations/SettingsTable';
import { SpendLimits } from './evaluations/SpendLimits';
import { TaskSetsDrawer } from './evaluations/TaskSetsDrawer';
import { TradeoffCard } from './evaluations/TradeoffCard';
import { UntestedCard } from './evaluations/UntestedCard';
import { WorkCard } from './evaluations/WorkCard';
import {
  BUDGET_CAPPED_STATE,
  buildEvalView,
  buildRunComparison,
  duration,
  effortText,
  formatCostDelta,
  formatPointsDelta,
  formatTimeDelta,
  hasMeasuredOrCapped,
  isTooLowToPick,
  isUnbrokenTie,
  percent,
  runPhase,
  usd,
  type EvalView,
  type RunComparison,
} from './evaluations/evalModel';
import { ModelDot } from './evaluations/parts';
import { readRunIdFromSearch, syncRunIdInUrl, useEvaluations } from './evaluations/useEvaluations';

export interface ModelEvaluationsViewProps {
  launcherOpen?: boolean;
  onLauncherOpenChange?: (open: boolean) => void;
  /** Loaded data, for tests. */
  initialOverview?: EvalOverviewApiResponse | null;
  initialRunDetail?: EvalRunDetail | null;
  initialCompareRunDetail?: EvalRunDetail | null;
  initialModels?: readonly ModelCatalogEntry[];
}

/** What the launcher opens with. */
interface Launch {
  from?: 'scratch' | 'logs';
  suiteId?: string | null;
  settings?: EvalSetting[];
  taskSet?: EvalTaskSet;
  editingTasks?: boolean;
}

const NO_MODELS: readonly ModelCatalogEntry[] = [];
const NONE_OFF: ReadonlySet<string> = new Set();

/** Which model, at which effort, gives the best result for the money. */
export function ModelEvaluationsView({
  launcherOpen = false,
  onLauncherOpenChange,
  initialOverview = null,
  initialRunDetail = null,
  initialCompareRunDetail = null,
  initialModels = NO_MODELS,
}: ModelEvaluationsViewProps) {
  const { route, setParams } = useRouter();
  const { can } = useSession();
  useDisplayCurrency();
  const { pushToast } = useToast();
  const routeRef = useRef(route);
  routeRef.current = route;
  const syncRunId = useCallback(
    (nextRunId: string | null) => {
      if (routeRef.current) {
        setParams({ run: nextRunId ?? undefined, evalRun: undefined }, { replace: true });
      } else {
        syncRunIdInUrl(nextRunId);
      }
    },
    [setParams],
  );
  const requestedRunId = route
    ? route.params.run?.trim() || route.params.evalRun?.trim() || null
    : typeof window !== 'undefined'
      ? readRunIdFromSearch(window.location.search ?? '')
      : null;
  const evals = useEvaluations({
    initialOverview,
    initialRun: initialRunDetail,
    initialCompareRun: initialCompareRunDetail,
    initialModels,
    requestedRunId,
    onSyncRunId: syncRunId,
  });
  const { overview, run } = evals;
  const [launch, setLaunch] = useState<Launch | null>(null);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [loadingSuiteId, setLoadingSuiteId] = useState<string | null>(null);
  const [starterLoadAttempted, setStarterLoadAttempted] = useState(false);
  const [audit, setAudit] = useState<AuditStart | null>(null);
  /** Settings that are switched off, for each run that was opened. */
  const [offByRun, setOffByRun] = useState<Record<string, ReadonlySet<string>>>({});

  const starterFilesOmitted = Boolean(overview?.starterKitCases?.some(caseFilesOmitted));
  const { ensureStarterTasksLoaded, ensureSuiteLoaded } = evals;

  useEffect(() => {
    if (!overview || !(launch !== null || launcherOpen) || !starterFilesOmitted || starterLoadAttempted) {
      return;
    }
    let cancelled = false;
    void ensureStarterTasksLoaded()
      .catch(() => null)
      .finally(() => {
        if (!cancelled) setStarterLoadAttempted(true);
      });
    return () => {
      cancelled = true;
    };
  }, [overview, launch, launcherOpen, starterFilesOmitted, starterLoadAttempted, ensureStarterTasksLoaded]);

  const catalog = evals.models.length > 0 ? evals.models : (overview?.activeModels ?? NO_MODELS);
  const teamDefault = overview?.teamDefault ?? null;
  const off = (run && offByRun[run.runId]) || NONE_OFF;
  const view = useMemo(() => (run ? buildEvalView(run, catalog, teamDefault, off) : null), [run, catalog, teamDefault, off]);
  const comparison = useMemo(
    () => (run && evals.compareRun && evals.compareRun.runId !== run.runId ? buildRunComparison(run, evals.compareRun, catalog) : null),
    [run, evals.compareRun, catalog],
  );

  if (!overview) {
    return evals.error ? (
      <LoadError what="Evaluations" detail={evals.error} onRetry={() => void evals.load()} />
    ) : (
      <div className="space-y-[18px]" data-testid="model-evaluations-loading">
        <Skeleton className="h-[250px] rounded-2xl" />
        <Grid>
          <Skeleton className="h-[420px] rounded-2xl [--span:7]" />
          <Skeleton className="h-[420px] rounded-2xl [--span:5]" />
        </Grid>
      </div>
    );
  }

  const canRun = can.canRunModelEvaluations;
  const ready = overview.runnerConfigured === true;
  const canStart = canRun && ready;
  const readyMade = overview.starterKitCases?.filter((c) => c.taskSet !== 'quick');
  const readyMadeCount = readyMade?.length ?? overview.starterKitCaseCount;
  const closeLauncher = () => {
    setLaunch(null);
    setStarterLoadAttempted(false);
    onLauncherOpenChange?.(false);
  };
  const openLauncher = async (next: Launch, closeTaskSets = false) => {
    const suiteId = next.suiteId ?? null;
    const existingSuite = suiteId ? overview.suites.find((s) => s.suiteId === suiteId) : null;
    const needsSuite = Boolean(suiteId && suiteNeedsFullCases(existingSuite));
    if (!needsSuite && !starterFilesOmitted) {
      if (closeTaskSets) setTasksOpen(false);
      setLaunch(next);
      return;
    }
    if (closeTaskSets) setLoadingSuiteId(suiteId ?? '__starter__');
    try {
      const [suiteResult] = await Promise.all([
        needsSuite && suiteId ? ensureSuiteLoaded(suiteId) : Promise.resolve(null),
        starterFilesOmitted ? ensureStarterTasksLoaded().catch(() => null) : Promise.resolve(null),
      ]);
      if (needsSuite && !suiteResult) return;
      if (starterFilesOmitted) setStarterLoadAttempted(true);
      if (closeTaskSets) setTasksOpen(false);
      setLaunch(next);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not load the saved tasks',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      if (closeTaskSets) setLoadingSuiteId(null);
    }
  };
  const setOff = (next: ReadonlySet<string>) => run && setOffByRun((was) => ({ ...was, [run.runId]: next }));
  const openSetting = (setting: EvalSetting) => setAudit({ setting });
  const openUntested = (setting: EvalSetting) =>
    setAudit({ setting, caseId: run?.cases.find((c) => !isTestedCase(c, run.harness))?.caseId ?? null });

  const phase = run ? runPhase(run) : null;
  const going = phase === 'starting' || phase === 'running';
  const hasScores = !going && view !== null && view.results.some(hasMeasuredOrCapped);
  const hasUntested = !going && view !== null && view.untested.length > 0;
  const shownSettings = view?.results.map((r) => r.setting) ?? [];

  return (
    <div className="space-y-[18px] pb-6" data-testid="model-evaluations-view">
      <RunBar
        run={run}
        runs={overview.recentRuns}
        opening={evals.opening}
        onOpen={(id) => void evals.open(id)}
        compareRunId={evals.compareRunId}
        comparing={evals.comparing}
        onCompare={(id) => void evals.compare(id)}
        onCopyError={() =>
          pushToast({
            variant: 'error',
            title: 'Could not copy link',
            description: 'Copy the address from your browser instead.',
          })
        }
      >
        {run && !going && canStart ? (
          <button
            type="button"
            data-testid="btn-run-again"
            onClick={() => void openLauncher({ suiteId: run.suiteId, settings: shownSettings })}
            className="ledger-btn-secondary"
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            Run again
          </button>
        ) : null}
        <button type="button" data-testid="btn-manage-suites" onClick={() => setTasksOpen(true)} className="ledger-btn-secondary">
          <FolderKanban className="size-3.5" aria-hidden="true" />
          Tasks
        </button>
        {can.canManageSettingsAndGuardrails ? (
          <SpendLimits
            defaultUsd={overview.evalDefaultMaxBudgetUsd || EVAL_DEFAULT_MAX_BUDGET_USD}
            maxUsd={overview.evalHardMaxBudgetUsd || EVAL_HARD_MAX_BUDGET_USD}
            onSaved={(caps) =>
              evals.setOverview(
                (prev) =>
                  prev && { ...prev, evalDefaultMaxBudgetUsd: caps.defaultUsd, evalHardMaxBudgetUsd: caps.maxUsd },
              )
            }
          />
        ) : null}
      </RunBar>

      {!ready ? <RunnerMissing compact={run !== null} /> : null}
      {!run && ready ? <FirstRun taskCount={readyMadeCount} onStart={canRun ? (from) => void openLauncher({ from }) : undefined} /> : null}

      {run && view && going ? (
        <RunProgress
          run={run}
          models={view.models}
          busy={evals.busy}
          onCancel={canRun ? evals.cancel : undefined}
          onResume={canStart ? evals.resume : undefined}
        />
      ) : null}
      {run && !going ? (
        <RunEnded
          run={run}
          busy={evals.busy}
          maxBudgetUsd={overview.evalHardMaxBudgetUsd || EVAL_HARD_MAX_BUDGET_USD}
          canResume={canStart}
          onResume={canStart ? evals.resume : undefined}
          onResumed={evals.keep}
          onRefresh={evals.refreshRun}
        />
      ) : null}
      {run && !going ? (
        <RecheckNote run={run} busy={evals.busy === 'recheck'} onRecheck={canRun ? evals.recheck : undefined} />
      ) : null}
      {run && phase === 'finished' && !hasScores && !hasUntested ? <NothingFinished onOpen={() => setAudit({})} /> : null}

      {run && !going && evals.comparing ? (
        <Card label="Loading comparison" testId="eval-run-comparison-loading">
          <Skeleton className="h-[180px] rounded-xl" />
        </Card>
      ) : null}
      {run && !going && !evals.comparing && comparison ? (
        <RunComparisonCard comparison={comparison} onClose={evals.clearComparison} />
      ) : null}

      {view && hasScores ? (
        <Results
          view={view}
          off={off}
          onOff={setOff}
          onOpen={openSetting}
          onAudit={setAudit}
          onAdd={canStart ? (setting) => void openLauncher({ suiteId: run?.suiteId, settings: [...shownSettings, setting] }) : undefined}
          action={
            <NextStep
              view={view}
              runId={run?.runId ?? null}
              moreTasks={(readyMade?.filter((c) => !isStopTask(c)).length ?? readyMadeCount) > view.codingTasks}
              onMoreTasks={canStart ? () => void openLauncher({ settings: shownSettings, taskSet: 'full' }) : undefined}
              onPickTasks={canStart ? () => void openLauncher({ suiteId: run?.suiteId, settings: shownSettings, editingTasks: true }) : undefined}
              onCompare={canStart ? () => void openLauncher({ suiteId: run?.suiteId, settings: shownSettings }) : undefined}
              onAudit={setAudit}
            />
          }
        />
      ) : null}
      {view && hasUntested ? <UntestedCard view={view} onOpen={openUntested} /> : null}

      <EvalRunLauncherDrawer
        open={(launch !== null || launcherOpen) && (!starterFilesOmitted || starterLoadAttempted)}
        onClose={closeLauncher}
        overview={overview}
        catalogModels={catalog}
        initialSourceMode={launch?.from}
        initialSuiteId={launch?.suiteId}
        initialSettings={launch?.settings}
        initialTaskSet={launch?.taskSet}
        initialEditingTasks={launch?.editingTasks}
        onRunCreated={evals.keep}
        onSuiteSaved={evals.saveSuite}
      />
      {run && view ? (
        <EvalTrialAuditDrawer
          run={run}
          view={view}
          start={audit}
          onClose={() => setAudit(null)}
          canExplain={canRun}
          onExplained={evals.saveExplanation}
          onLoadTrial={evals.loadTrialDetail}
        />
      ) : null}
      <TaskSetsDrawer
        open={tasksOpen}
        suites={overview.suites}
        canRun={canRun}
        loadingSuiteId={loadingSuiteId}
        onClose={() => setTasksOpen(false)}
        onRun={(suite) => void openLauncher({ suiteId: suite?.suiteId ?? null }, true)}
        onDelete={(id) => evals.removeSuite(id)}
        onRestored={evals.saveSuite}
        onLoadSuites={(includeArchived) => listEvalSuites({ includeArchived })}
      />
    </div>
  );
}

/** The cards, from the answer to every number. Each one answers one question. */
function Results({
  view,
  off,
  onOff,
  onOpen,
  onAudit,
  onAdd,
  action,
}: {
  view: EvalView;
  off: ReadonlySet<string>;
  onOff: (off: ReadonlySet<string>) => void;
  onOpen: (setting: EvalSetting) => void;
  onAudit: (start: AuditStart) => void;
  onAdd?: (setting: EvalSetting) => void;
  action: ReactNode;
}) {
  // With fewer than two dots there is nothing to weigh against each other.
  const chart = view.results.filter((r) => r.solved > 0 && r.costPerTaskUsd > 0).length > 1;
  const cost = hasFailureCost(view);
  const effortCols = new Set(
    view.results
      .filter(hasMeasuredOrCapped)
      .flatMap((r) => view.models.levelsOf(r.setting.modelId))
      .filter((e) => e !== 'default'),
  ).size;
  const wideGrid = effortCols >= 5;
  const show = (setting: EvalSetting) => onOff(new Set([...off].filter((key) => key !== settingKey(setting))));
  const grid = (span: 5 | 6 | 12) => <EffortGridCard view={view} span={span} onOpen={onOpen} onAdd={onAdd} onShow={show} />;
  return (
    <>
      <SettingToggles view={view} off={off} onChange={onOff} />
      <AnswerCard view={view} onOpen={onOpen} action={action} />
      {chart ? (
        <Grid>
          <TradeoffCard view={view} span={wideGrid ? 6 : 7} />
          {grid(wideGrid ? 6 : 5)}
        </Grid>
      ) : null}
      {chart ? null : <Grid>{grid(12)}</Grid>}
      <Grid>
        {cost ? <FailureCostCard view={view} span={6} /> : null}
        <FailuresCard view={view} onOpen={onAudit} span={cost ? 6 : 12} />
      </Grid>
      <WorkCard view={view} onOpen={onAudit} />
      <SafetyCard view={view} onOpen={onAudit} />
      <SettingsTable view={view} onOpen={onOpen} />
    </>
  );
}

/** The one thing to do with this answer. Routing only gets a model once the answer is more than a first look. */
function NextStep({
  view,
  runId,
  moreTasks,
  onMoreTasks,
  onPickTasks,
  onCompare,
  onAudit,
}: {
  view: EvalView;
  runId: string | null;
  /** The ready-made set has more tasks than this run. */
  moreTasks: boolean;
  onMoreTasks?: () => void;
  onPickTasks?: () => void;
  onCompare?: () => void;
  onAudit: (start: AuditStart) => void;
}) {
  const { navigate } = useRouter();
  const { can } = useSession();
  useDisplayCurrency();
  const { state, certainty } = view.answer;
  const tooLow = isTooLowToPick(view.best) || (state === 'none_solved' && view.answer.top !== null);

  if (tooLow && onCompare) {
    return (
      <button type="button" data-testid="btn-try-stronger" onClick={onCompare} className="ledger-btn-primary">
        <Play className="size-3.5" aria-hidden="true" />
        Try higher effort or stronger models
      </button>
    );
  }
  if (state === 'none_solved' || state === 'ruled_out' || state === 'empty') {
    const shown = new Set(view.results.map((r) => settingKey(r.setting)));
    const trialIds = view.trials
      .filter((t) => shown.has(settingKey(t)) && !t.wasDowngraded && EVAL_GATE_CHECKS.some((id) => t.checks?.[id]?.state === 'failed'))
      .map((t) => t.trialId);
    return (
      <button
        type="button"
        data-testid="btn-see-attempts"
        onClick={() => onAudit(state === 'ruled_out' && trialIds.length > 0 ? { trialId: trialIds[0], trialIds } : {})}
        className="ledger-btn-primary"
      >
        <ListChecks className="size-3.5" aria-hidden="true" />
        See the attempts
      </button>
    );
  }
  if (state === 'one_setting') {
    return onCompare ? (
      <button type="button" data-testid="btn-compare" onClick={onCompare} className="ledger-btn-primary">
        <Play className="size-3.5" aria-hidden="true" />
        Compare it with others
      </button>
    ) : null;
  }
  if (tooLow) return null;
  if (certainty.level < 2 || isUnbrokenTie(view.answer)) {
    if (moreTasks && onMoreTasks) {
      return (
        <button type="button" data-testid="btn-more-tasks" onClick={onMoreTasks} className="ledger-btn-primary">
          <Play className="size-3.5" aria-hidden="true" />
          Test more tasks to be sure
        </button>
      );
    }
    if (!onPickTasks) return null;
    const finished = view.results.filter((r) => r.attempts > 0);
    const allPerfect = finished.length > 1 && finished.every((r) => r.solveRate >= 1 - 1e-9);
    return (
      <button type="button" data-testid="btn-more-tasks-own" onClick={onPickTasks} className="ledger-btn-primary">
        <Play className="size-3.5" aria-hidden="true" />
        {allPerfect ? 'Try harder tasks or lower effort' : 'Run with more tasks'}
      </button>
    );
  }
  const { best } = view;
  if (!best || !can.canManageModelsAndVault) return null;
  const short = view.models.shortOf(best.setting.modelId);
  const effort = effortText(best.setting.effort);
  return (
    <div className="flex flex-col items-start gap-1.5">
      <button
        type="button"
        data-testid="btn-handoff-routing"
        onClick={() =>
          navigate({
            page: 'models',
            view: 'routing',
            params: { action: 'apply_downgrade', targetModel: best.setting.modelId, ...(runId ? { evalRun: runId } : {}) },
          })
        }
        className="ledger-btn-primary"
      >
        <Route className="size-3.5" aria-hidden="true" />
        Use as fallback near spend cap
      </button>
      <span className="max-w-[40ch] text-pretty text-caption text-muted">
        {effort
          ? `Switches to ${short} when a team nears its cap. Set effort to ${effort} in the client to match these scores.`
          : `Switches to ${short} when a team nears its cap.`}
      </span>
    </div>
  );
}

/** Side-by-side solve rate bars and delta table comparing the open run against a second completed run. */
export function RunComparisonCard({
  comparison,
  onClose,
}: {
  comparison: RunComparison;
  onClose: () => void;
}) {
  const { rows, currentLabel, baselineLabel, scopedToSharedTasks, sharedCaseCount } = comparison;
  const title =
    rows.length === 0
      ? 'No shared settings to compare'
      : `Comparing ${pluralize(rows.length, 'shared setting')}`;
  const finding =
    rows.length === 0
      ? 'Pick a run that tested at least one of the same models and effort levels.'
      : scopedToSharedTasks
        ? `Matched on ${pluralize(sharedCaseCount, 'shared task')}.`
        : 'Different task sets, so scores may not match directly.';

  return (
    <Card
      flush={rows.length > 0}
      icon={GitCompareArrows}
      tone="blue"
      title={title}
      finding={finding}
      testId="eval-run-comparison"
      action={
        <button
          type="button"
          data-testid="btn-close-eval-comparison"
          onClick={onClose}
          className="ledger-btn-secondary ledger-btn-sm"
        >
          <X className="size-3.5" aria-hidden="true" />
          Close
        </button>
      }
    >
      {rows.length === 0 ? (
        <p className="text-small text-muted">
          {currentLabel} vs {baselineLabel}.
        </p>
      ) : (
        <>
          <div className="border-t border-line px-[18px] py-4">
            <Legend
              className="mb-3"
              items={[
                { label: `Current: ${currentLabel}`, color: 'var(--plot-fill)' },
                { label: `Previous: ${baselineLabel}`, color: 'var(--viz-0)' },
              ]}
            />
            <ul className="grid grid-cols-1 gap-x-8 gap-y-3 lg:grid-cols-2" aria-label="Solve rate comparison">
              {rows.map((row) => {
                const curScored = row.currentAttempts > 0;
                const baseScored = row.baselineAttempts > 0;
                const bothScored = curScored && baseScored;
                const roundedPts = Math.round(row.rateDeltaPts);
                const rateTone = roundedPts > 0 ? 'good' : roundedPts < 0 ? 'bad' : 'plain';
                return (
                  <li key={row.key} className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-small">
                      <span className="flex min-w-0 items-center gap-2 font-semibold text-secondary-ink">
                        <ModelDot color={row.color} />
                        <span className="truncate">{row.label}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2 font-mono-tabular">
                        <span className="text-ink">
                          {curScored ? percent(row.currentRate) : 'No scored attempts'}
                        </span>
                        <span className="text-caption text-muted">
                          vs {baseScored ? percent(row.baselineRate) : 'No scored attempts'}
                        </span>
                        {bothScored ? (
                          <Chip tone={rateTone}>{formatPointsDelta(row.rateDeltaPts)}</Chip>
                        ) : (
                          <Chip tone={BUDGET_CAPPED_STATE.tone} title={BUDGET_CAPPED_STATE.note}>
                            {BUDGET_CAPPED_STATE.label}
                          </Chip>
                        )}
                      </span>
                    </div>
                    <div className="space-y-1" aria-hidden="true">
                      <div className="h-2 overflow-hidden rounded-full bg-well">
                        <span
                          className="anim-grow-x block h-full rounded-full bg-plot-fill transition-[width] duration-300"
                          style={{ width: `${curScored ? Math.round(row.currentRate * 100) : 0}%` }}
                        />
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-well">
                        <span
                          className="anim-grow-x block h-full rounded-full bg-viz-0 transition-[width] duration-300"
                          style={{ width: `${baseScored ? Math.round(row.baselineRate * 100) : 0}%` }}
                        />
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
          <Table bare label="Run comparison by setting" minWidth={720} testId="eval-run-comparison-table">
            <thead>
              <tr>
                <Th>Setting</Th>
                <Th align="right">Solve rate</Th>
                <Th align="right">Rate change</Th>
                <Th align="right">Cost per solved task</Th>
                <Th align="right">Cost change</Th>
                <Th align="right">Average time</Th>
                <Th align="right">Time change</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const curScored = row.currentAttempts > 0;
                const baseScored = row.baselineAttempts > 0;
                const bothScored = curScored && baseScored;
                const roundedPts = Math.round(row.rateDeltaPts);
                const costCls =
                  row.costDeltaUsd === null || Math.abs(row.costDeltaUsd) < 0.0005
                    ? 'text-muted'
                    : row.costDeltaUsd < 0
                      ? 'text-good'
                      : 'text-bad';
                const timeCls =
                  !bothScored || Math.abs(row.timeDeltaMs) < 500
                    ? 'text-muted'
                    : row.timeDeltaMs < 0
                      ? 'text-good'
                      : 'text-bad';
                const cappedTotal = row.currentBudgetCapped + row.baselineBudgetCapped;
                return (
                  <tr
                    key={row.key}
                    data-testid={`eval-compare-row-${row.key}`}
                    className="font-mono-tabular whitespace-nowrap text-ink"
                  >
                    <td>
                      <span className="flex items-center gap-2">
                        <ModelDot color={row.color} />
                        <span className="font-semibold">{row.label}</span>
                        {cappedTotal > 0 ? (
                          <Chip tone="warn" title={BUDGET_CAPPED_STATE.note}>
                            {BUDGET_CAPPED_STATE.label}
                          </Chip>
                        ) : null}
                      </span>
                    </td>
                    <td className="text-right">
                      <span className="font-semibold">
                        {curScored ? percent(row.currentRate) : 'No scored attempts'}
                      </span>{' '}
                      <span className="text-caption text-muted">
                        vs {baseScored ? percent(row.baselineRate) : 'No scored attempts'}
                      </span>
                    </td>
                    <td
                      className={cn(
                        'text-right font-semibold',
                        !bothScored
                          ? 'text-muted'
                          : roundedPts > 0
                            ? 'text-good'
                            : roundedPts < 0
                              ? 'text-bad'
                              : 'text-muted',
                      )}
                    >
                      {bothScored ? formatPointsDelta(row.rateDeltaPts) : 'N/A'}
                    </td>
                    <td className="text-right">
                      <span className="font-semibold">
                        {row.currentCostPerSolvedUsd !== null ? usd(row.currentCostPerSolvedUsd) : 'N/A'}
                      </span>{' '}
                      <span className="text-caption text-muted">
                        vs {row.baselineCostPerSolvedUsd !== null ? usd(row.baselineCostPerSolvedUsd) : 'N/A'}
                      </span>
                    </td>
                    <td className={cn('text-right font-semibold', costCls)}>
                      {formatCostDelta(row.costDeltaUsd, row.costDeltaPct)}
                    </td>
                    <td className="text-right">
                      <span className="font-semibold">
                        {curScored ? duration(row.currentTimeMs) : 'N/A'}
                      </span>{' '}
                      <span className="text-caption text-muted">
                        vs {baseScored ? duration(row.baselineTimeMs) : 'N/A'}
                      </span>
                    </td>
                    <td className={cn('text-right font-semibold', timeCls)}>
                      {bothScored ? formatTimeDelta(row.timeDeltaMs, row.timeDeltaPct) : 'N/A'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </>
      )}
    </Card>
  );
}
