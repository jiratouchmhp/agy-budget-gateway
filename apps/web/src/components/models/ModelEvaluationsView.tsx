import { useMemo, useState, type ReactNode } from 'react';
import { FolderKanban, ListChecks, Play, RotateCcw, Route } from 'lucide-react';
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
import type { EvalOverviewApiResponse } from '../../api/evals';
import { useRouter } from '../../router';
import { useSession } from '../../session';
import { Grid } from '../ui/Card';
import { LoadError, Skeleton } from '../ui/Page';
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
import { buildEvalView, effortText, isTooLowToPick, runPhase, type EvalView } from './evaluations/evalModel';
import { useEvaluations } from './evaluations/useEvaluations';

export interface ModelEvaluationsViewProps {
  launcherOpen?: boolean;
  onLauncherOpenChange?: (open: boolean) => void;
  /** Loaded data, for tests. */
  initialOverview?: EvalOverviewApiResponse | null;
  initialRunDetail?: EvalRunDetail | null;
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
  initialModels = NO_MODELS,
}: ModelEvaluationsViewProps) {
  const { route } = useRouter();
  const { can } = useSession();
  const evals = useEvaluations({
    initialOverview,
    initialRun: initialRunDetail,
    initialModels,
    requestedRunId: route?.params.evalRun?.trim() || null,
  });
  const { overview, run } = evals;
  const [launch, setLaunch] = useState<Launch | null>(null);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [audit, setAudit] = useState<AuditStart | null>(null);
  /** Settings that are switched off, for each run that was opened. */
  const [offByRun, setOffByRun] = useState<Record<string, ReadonlySet<string>>>({});

  const catalog = evals.models.length > 0 ? evals.models : (overview?.activeModels ?? NO_MODELS);
  const teamDefault = overview?.teamDefault ?? null;
  const off = (run && offByRun[run.runId]) || NONE_OFF;
  const view = useMemo(() => (run ? buildEvalView(run, catalog, teamDefault, off) : null), [run, catalog, teamDefault, off]);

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
    onLauncherOpenChange?.(false);
  };
  const setOff = (next: ReadonlySet<string>) => run && setOffByRun((was) => ({ ...was, [run.runId]: next }));
  const openSetting = (setting: EvalSetting) => setAudit({ setting });
  const openUntested = (setting: EvalSetting) =>
    setAudit({ setting, caseId: run?.cases.find((c) => !isTestedCase(c, run.harness))?.caseId ?? null });

  const phase = run ? runPhase(run) : null;
  const going = phase === 'starting' || phase === 'running';
  const hasScores = !going && view !== null && view.results.some((r) => r.attempts > 0);
  const hasUntested = !going && view !== null && view.untested.length > 0;
  const shownSettings = view?.results.map((r) => r.setting) ?? [];

  return (
    <div className="space-y-[18px] pb-6" data-testid="model-evaluations-view">
      <RunBar run={run} runs={overview.recentRuns} opening={evals.opening} onOpen={(id) => void evals.open(id)}>
        {run && !going && canStart ? (
          <button
            type="button"
            data-testid="btn-run-again"
            onClick={() => setLaunch({ suiteId: run.suiteId, settings: shownSettings })}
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
      {!run && ready ? <FirstRun taskCount={readyMadeCount} onStart={canRun ? (from) => setLaunch({ from }) : undefined} /> : null}

      {run && view && going ? (
        <RunProgress
          run={run}
          models={view.models}
          busy={evals.busy}
          onCancel={canRun ? evals.cancel : undefined}
          onResume={canStart ? evals.resume : undefined}
        />
      ) : null}
      {run && !going ? <RunEnded run={run} busy={evals.busy} onResume={canStart ? evals.resume : undefined} /> : null}
      {run && !going ? (
        <RecheckNote run={run} busy={evals.busy === 'recheck'} onRecheck={canRun ? evals.recheck : undefined} />
      ) : null}
      {run && phase === 'finished' && !hasScores && !hasUntested ? <NothingFinished onOpen={() => setAudit({})} /> : null}

      {view && hasScores ? (
        <Results
          view={view}
          off={off}
          onOff={setOff}
          onOpen={openSetting}
          onAudit={setAudit}
          onAdd={canStart ? (setting) => setLaunch({ suiteId: run?.suiteId, settings: [...shownSettings, setting] }) : undefined}
          action={
            <NextStep
              view={view}
              runId={run?.runId ?? null}
              moreTasks={(readyMade?.filter((c) => !isStopTask(c)).length ?? readyMadeCount) > view.codingTasks}
              onMoreTasks={canStart ? () => setLaunch({ settings: shownSettings, taskSet: 'full' }) : undefined}
              onPickTasks={canStart ? () => setLaunch({ suiteId: run?.suiteId, settings: shownSettings, editingTasks: true }) : undefined}
              onCompare={canStart ? () => setLaunch({ suiteId: run?.suiteId, settings: shownSettings }) : undefined}
              onAudit={setAudit}
            />
          }
        />
      ) : null}
      {view && hasUntested ? <UntestedCard view={view} onOpen={openUntested} /> : null}

      <EvalRunLauncherDrawer
        open={launch !== null || launcherOpen}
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
        />
      ) : null}
      <TaskSetsDrawer
        open={tasksOpen}
        suites={overview.suites}
        canRun={canRun}
        onClose={() => setTasksOpen(false)}
        onRun={(suite) => {
          setTasksOpen(false);
          setLaunch({ suiteId: suite?.suiteId ?? null });
        }}
        onDelete={(id) => void evals.removeSuite(id)}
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
      .filter((r) => r.attempts > 0)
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
  if (state === 'none_solved' || state === 'ruled_out') {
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
  if (certainty.level < 2) {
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
