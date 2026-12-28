import { useMemo, useState } from 'react';
import { FolderKanban, Play, Route } from 'lucide-react';
import {
  EVAL_DEFAULT_MAX_BUDGET_USD,
  EVAL_HARD_MAX_BUDGET_USD,
  cheapestPerJob,
  isTestedCase,
  type EvalJobType,
  type EvalRunDetail,
  type EvalSetting,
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
import { EffortWorthCard, modelsWithLevels } from './evaluations/EffortWorthCard';
import { JobPicksCard } from './evaluations/JobPicksCard';
import { RunBar } from './evaluations/RunBar';
import { FirstRun, RunEnded, RunProgress, RunnerMissing } from './evaluations/RunStates';
import { SettingsTable } from './evaluations/SettingsTable';
import { SpendLimits } from './evaluations/SpendLimits';
import { TaskSetsDrawer } from './evaluations/TaskSetsDrawer';
import { TradeoffCard } from './evaluations/TradeoffCard';
import { UntestedCard } from './evaluations/UntestedCard';
import { buildEvalView, runPhase } from './evaluations/evalModel';
import { useEvaluations } from './evaluations/useEvaluations';

export interface ModelEvaluationsViewProps {
  launcherOpen?: boolean;
  onLauncherOpenChange?: (open: boolean) => void;
  /** Loaded data, for tests. */
  initialOverview?: EvalOverviewApiResponse | null;
  initialRunDetail?: EvalRunDetail | null;
  initialModels?: readonly ModelCatalogEntry[];
}

const NO_MODELS: readonly ModelCatalogEntry[] = [];

/** Which model, at which effort, gives the best result for the money. */
export function ModelEvaluationsView({
  launcherOpen = false,
  onLauncherOpenChange,
  initialOverview = null,
  initialRunDetail = null,
  initialModels = NO_MODELS,
}: ModelEvaluationsViewProps) {
  const { route, navigate } = useRouter();
  const { can } = useSession();
  const evals = useEvaluations({
    initialOverview,
    initialRun: initialRunDetail,
    initialModels,
    requestedRunId: route?.params.evalRun?.trim() || null,
  });
  const { overview, run } = evals;
  const [launch, setLaunch] = useState<{ from: 'scratch' | 'logs'; suiteId: string | null } | null>(null);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [audit, setAudit] = useState<AuditStart | null>(null);

  const catalog = evals.models.length > 0 ? evals.models : (overview?.activeModels ?? NO_MODELS);
  const teamDefault = overview?.teamDefault ?? null;
  const view = useMemo(() => (run ? buildEvalView(run, catalog, teamDefault) : null), [run, catalog, teamDefault]);
  const jobs = useMemo(
    () => (run && view ? cheapestPerJob(view.results, run.trials, run.cases, run.harness) : []),
    [run, view],
  );

  if (!overview) {
    return evals.error ? (
      <LoadError what="Evaluations" detail={evals.error} onRetry={() => void evals.load()} />
    ) : (
      <div className="space-y-[18px]" data-testid="model-evaluations-loading">
        <Skeleton className="h-[200px] rounded-2xl" />
        <Grid>
          <Skeleton className="h-[440px] rounded-2xl [--span:8]" />
          <Skeleton className="h-[440px] rounded-2xl [--span:4]" />
        </Grid>
      </div>
    );
  }

  const canRun = can.canRunModelEvaluations;
  const ready = overview.runnerConfigured === true;
  const taskCount = overview.starterKitCases?.length ?? overview.starterKitCaseCount;
  const openLauncher = (from: 'scratch' | 'logs' = 'scratch', suiteId: string | null = null) =>
    setLaunch({ from, suiteId });
  const closeLauncher = () => {
    setLaunch(null);
    onLauncherOpenChange?.(false);
  };
  const openSetting = (setting: EvalSetting) => setAudit({ setting });
  const openUntested = (setting: EvalSetting) =>
    setAudit({ setting, caseId: run?.cases.find((c) => !isTestedCase(c, run.harness))?.caseId ?? null });
  const openJob = (job: EvalJobType, setting: EvalSetting | null) =>
    setAudit({ setting, caseId: run?.cases.find((c) => c.jobType === job && isTestedCase(c, run.harness))?.caseId ?? null });

  const phase = run ? runPhase(run) : null;
  const going = phase === 'starting' || phase === 'running';
  const hasScores = !going && view !== null && view.results.some((r) => r.attempts > 0);
  const hasResults = hasScores || (!going && view !== null && view.untested.length > 0);
  const showSteps = view !== null && view.answer.state !== 'none_solved' && modelsWithLevels(view).length > 0;
  const showChart = view !== null && view.answer.state !== 'none_solved' && (view.best !== null || view.hasEffort);
  const best = view?.best ?? null;

  return (
    <div className="space-y-[18px] pb-6" data-testid="model-evaluations-view">
      <RunBar run={run} runs={overview.recentRuns} opening={evals.opening} onOpen={(id) => void evals.open(id)}>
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
        <button type="button" data-testid="btn-manage-suites" onClick={() => setTasksOpen(true)} className="ledger-btn-secondary">
          <FolderKanban className="size-3.5" aria-hidden="true" />
          Tasks
        </button>
      </RunBar>

      {!ready ? <RunnerMissing compact={run !== null} /> : null}
      {!run && ready ? <FirstRun taskCount={taskCount} onStart={canRun ? openLauncher : undefined} /> : null}

      {run && view && going ? (
        <RunProgress
          run={run}
          models={view.models}
          busy={evals.busy}
          onCancel={canRun ? evals.cancel : undefined}
          onResume={canRun && ready ? evals.resume : undefined}
        />
      ) : null}
      {run && !going ? (
        <RunEnded
          run={run}
          busy={evals.busy}
          onResume={canRun && ready ? evals.resume : undefined}
          onStart={canRun && ready ? () => openLauncher('scratch', run.suiteId) : undefined}
        />
      ) : null}

      {view && !going && (hasResults || phase === 'finished') ? (
        <AnswerCard
          view={view}
          onOpen={openSetting}
          action={
            best && can.canManageModelsAndVault ? (
              <>
                <button
                  type="button"
                  data-testid="btn-handoff-routing"
                  onClick={() =>
                    navigate({
                      page: 'models',
                      view: 'routing',
                      params: {
                        action: 'apply_downgrade',
                        targetModel: best.setting.modelId,
                        ...(run ? { evalRun: run.runId } : {}),
                      },
                    })
                  }
                  className="ledger-btn-secondary"
                >
                  <Route className="size-3.5" aria-hidden="true" />
                  Use {view.models.shortOf(best.setting.modelId)} when a budget runs low
                </button>
                <span className="text-small text-muted">Effort is not changed.</span>
              </>
            ) : view.answer.state === 'none_solved' ? (
              <button type="button" data-testid="btn-see-attempts" onClick={() => setAudit({})} className="ledger-btn-primary">
                See the attempts
              </button>
            ) : !best && canRun && ready ? (
              <button type="button" data-testid="btn-run-comparison" onClick={() => openLauncher()} className="ledger-btn-primary">
                <Play className="size-3.5" aria-hidden="true" />
                {taskCount > 0 ? `Run the ${taskCount}-task comparison` : 'Start an evaluation'}
              </button>
            ) : undefined
          }
        />
      ) : null}

      {view && hasScores ? (
        <>
          {showChart || showSteps ? (
            <Grid>
              {showChart ? <TradeoffCard view={view} span={showSteps ? 8 : 12} /> : null}
              {showSteps ? <EffortWorthCard view={view} span={showChart ? 4 : 12} /> : null}
            </Grid>
          ) : null}
          {(best || view.hasEffort) && jobs.some((j) => j.pick) ? <JobPicksCard view={view} jobs={jobs} onOpen={openJob} /> : null}
          <SettingsTable view={view} onOpen={openSetting} />
        </>
      ) : null}
      {view && hasResults && view.untested.length > 0 ? <UntestedCard view={view} onOpen={openUntested} /> : null}

      <EvalRunLauncherDrawer
        open={launch !== null || launcherOpen}
        onClose={closeLauncher}
        overview={overview}
        catalogModels={catalog}
        initialSourceMode={launch?.from}
        initialSuiteId={launch?.suiteId}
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
          openLauncher('scratch', suite?.suiteId ?? null);
        }}
        onDelete={(id) => void evals.removeSuite(id)}
      />
    </div>
  );
}
