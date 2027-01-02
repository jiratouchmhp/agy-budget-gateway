import { useEffect, useMemo, useState } from 'react';
import {
  EVAL_DEFAULT_MAX_BUDGET_USD,
  EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
  EVAL_HARD_MAX_BUDGET_USD,
  settingKey,
  type EvalLogCandidate,
  type EvalRunDetail,
  type EvalSetting,
  type EvalSuite,
  type EvalTaskSet,
  type ModelCatalogEntry,
} from '@agy/shared';
import {
  createEvalRun,
  createEvalSuite,
  fetchEvalPreflight,
  findFailedStart,
  type EvalOverviewApiResponse,
} from '../../api/evals';
import { useDisplayCurrency } from '../../session';
import { cn } from '../../utils/cn';
import { pluralize } from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { Callout } from '../ui/Callout';
import { Segmented } from '../ui/KpiTabs';
import { LaunchBar } from './evaluations/LaunchBar';
import type { LogSource } from './evaluations/LogTasksPanel';
import { SettingsGrid } from './evaluations/SettingsGrid';
import { TasksCard } from './evaluations/TasksCard';
import { budgetCappedMap, usd } from './evaluations/evalModel';
import {
  MIN_AFFORDABLE_TASKS_PER_MODEL,
  MIN_RUN_BUDGET_USD,
  TASK_DIFFICULTY_LABELS,
  costAgainstLimit,
  estimateRun,
  estimatedTasksPerModel,
  findSameSuite,
  lastRunSettings,
  limitLine,
  offeredPicks,
  parsePreflightResult,
  pastPrices,
  proofLine,
  roughUsd,
  savings,
  settingName,
  settingsOf,
  startProblem,
  starterPicks,
  summarizeBudgetPreflight,
  testableModels,
  toCaseInput,
  toGridModels,
  togglePick,
  type Picks,
  type PreflightResultLike,
  type PreflightWarningLike,
  type Saving,
} from './evaluations/launcherModel';
import { useLaunchTasks } from './evaluations/useLaunchTasks';

export type TriesChoice = '1' | '3';

export interface EvalRunLauncherDrawerProps {
  open: boolean;
  onClose: () => void;
  overview: EvalOverviewApiResponse;
  catalogModels: readonly ModelCatalogEntry[];
  initialSourceMode?: 'logs' | 'scratch';
  initialSuiteId?: string | null;
  /** Settings to select when opening, such as from Run again or an untested grid cell. */
  initialSettings?: readonly EvalSetting[];
  /** Ready-made set to open with, such as Full set from the Answer card. */
  initialTaskSet?: EvalTaskSet | null;
  initialLogSource?: LogSource;
  initialLogCandidates?: readonly EvalLogCandidate[];
  initialTries?: TriesChoice;
  initialEditingTasks?: boolean;
  onRunCreated: (detail: EvalRunDetail) => void;
  onSuiteSaved?: (suite: EvalSuite) => void;
}

const MIN_REASON_LENGTH = 6;

type OverviewBudgetFields = {
  budgetBlocked?: boolean;
  budgetWarnings?: readonly PreflightWarningLike[];
};

/** One screen to pick models and effort levels, tasks, tries and the spend limit before starting a run. */
export function EvalRunLauncherDrawer(props: EvalRunLauncherDrawerProps) {
  // Mounted anew each time, so it always opens with fresh choices.
  return props.open ? <Launcher {...props} /> : null;
}

function Launcher({
  onClose,
  overview,
  catalogModels,
  initialSourceMode = 'scratch',
  initialSuiteId = null,
  initialSettings,
  initialTaskSet = null,
  initialLogSource,
  initialLogCandidates,
  initialTries = '1',
  initialEditingTasks = false,
  onRunCreated,
  onSuiteSaved,
}: EvalRunLauncherDrawerProps) {
  const maxBudgetUsd = overview.evalHardMaxBudgetUsd || EVAL_HARD_MAX_BUDGET_USD;
  const draftModelId = overview.defaultJudgeModelId ?? undefined;

  const { currency, rate } = useDisplayCurrency();
  const pricingCatalog = useMemo(
    () => (catalogModels.length > 0 ? catalogModels : (overview.activeModels ?? [])),
    [catalogModels, overview.activeModels],
  );
  const gridModels = useMemo(
    () => toGridModels(testableModels(catalogModels, overview.activeModels ?? [])),
    [catalogModels, overview.activeModels],
  );
  const activeSuites = useMemo(() => overview.suites.filter((s) => !s.archivedAt), [overview.suites]);
  const prices = useMemo(() => pastPrices(overview.costHistory ?? []), [overview.costHistory]);
  const budgetCapped = useMemo(
    () => budgetCappedMap(overview.latestRunDetail),
    [overview.latestRunDetail],
  );
  const lastRun = useMemo(() => {
    const runs =
      overview.recentRuns.length > 0
        ? overview.recentRuns
        : overview.latestRunDetail
          ? [overview.latestRunDetail]
          : [];
    return offeredPicks(gridModels, lastRunSettings(runs)).picks;
  }, [gridModels, overview.recentRuns, overview.latestRunDetail]);

  const teamSetting = useMemo(() => {
    if (!overview.teamDefault) return null;
    const { picks: found } = offeredPicks(gridModels, [overview.teamDefault]);
    const [setting] = settingsOf(gridModels, found);
    return setting ? { key: settingKey(setting), name: settingName(gridModels, setting) } : null;
  }, [gridModels, overview.teamDefault]);

  const [initial] = useState(() => {
    if (initialSettings !== undefined) return offeredPicks(gridModels, initialSettings);
    if (lastRun.size > 0) return { picks: lastRun, missing: 0 };
    return { picks: starterPicks(gridModels, pricingCatalog), missing: 0 };
  });

  const [picks, setPicks] = useState<Picks>(initial.picks);
  const [editingTasks, setEditingTasks] = useState(initialEditingTasks || initialSourceMode === 'logs');
  const [tries, setTries] = useState<TriesChoice>(initialTries);
  const [limit, setLimit] = useState(() =>
    String(
      Math.min(
        maxBudgetUsd,
        Math.max(MIN_RUN_BUDGET_USD, overview.evalDefaultMaxBudgetUsd || EVAL_DEFAULT_MAX_BUDGET_USD),
      ),
    ),
  );
  const [confirmed, setConfirmed] = useState(false);
  const [allowPartial, setAllowPartial] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preflight, setPreflight] = useState<PreflightResultLike | null>(null);

  useEffect(() => {
    if (overview.canRunEvaluations === false) return;
    let cancelled = false;
    void Promise.resolve(fetchEvalPreflight())
      .then((raw: unknown) => {
        if (!cancelled) setPreflight(parsePreflightResult(raw));
      })
      .catch(() => null);
    return () => {
      cancelled = true;
    };
  }, [overview.canRunEvaluations]);

  const tasks = useLaunchTasks({ overview, initialSuiteId, initialTaskSet });

  const settings = useMemo(() => settingsOf(gridModels, picks), [gridModels, picks]);
  const triesNum = Number(tries);
  const attempts = settings.length * tasks.chosen.length * triesNum;
  const cost = useMemo(
    () =>
      estimateRun(settings, tasks.chosen.length, triesNum, prices, {
        catalog: pricingCatalog,
        taskItems: tasks.chosen,
        isQuick: tasks.set === 'quick',
      }),
    [settings, tasks.chosen, triesNum, prices, pricingCatalog, tasks.set],
  );
  const taskEstimates = useMemo(() => {
    const map = new Map<string, number>();
    const rows = cost.perTask ?? [];
    for (let i = 0; i < tasks.chosen.length && i < rows.length; i += 1) {
      map.set(tasks.chosen[i].localId, rows[i].totalUsd);
    }
    return map;
  }, [cost.perTask, tasks.chosen]);
  const limitUsd = Number(limit);
  const limitOk = limitUsd >= MIN_RUN_BUDGET_USD && limitUsd <= maxBudgetUsd;
  const mostUsd = useMemo(() => {
    const capSum = (cost.bySetting ?? []).reduce((sum, s) => sum + s.perAttemptCapUsd, 0);
    const raw = capSum > 0 ? capSum * tasks.chosen.length * triesNum : attempts * EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD;
    return Math.min(limitOk ? limitUsd : maxBudgetUsd, raw);
  }, [cost.bySetting, tasks.chosen.length, triesNum, attempts, limitOk, limitUsd, maxBudgetUsd]);

  const overviewBudget = overview as EvalOverviewApiResponse & OverviewBudgetFields;
  const budgetBanner = useMemo(
    () =>
      summarizeBudgetPreflight({
        overviewBlocked: overviewBudget.budgetBlocked === true,
        overviewWarnings: overviewBudget.budgetWarnings ?? [],
        preflight,
        limitUsd: limitOk ? limitUsd : 0,
      }),
    [overviewBudget.budgetBlocked, overviewBudget.budgetWarnings, preflight, limitOk, limitUsd, currency, rate],
  );

  const hasPrompts = tasks.current.hasPrompts;
  const outsideIds = useMemo(() => new Set(gridModels.filter((m) => m.outside).map((m) => m.modelId)), [gridModels]);
  const mustConfirm = hasPrompts && settings.some((s) => outsideIds.has(s.modelId));
  const needsReason = hasPrompts && tasks.current.logs?.source === 'logs_soc' && tasks.current.suiteId === null;
  const reasonMissing = needsReason && (tasks.current.logs?.accessReason.trim().length ?? 0) < MIN_REASON_LENGTH;

  useEffect(() => {
    if (!mustConfirm) setConfirmed(false);
  }, [mustConfirm]);

  const ways = useMemo(
    () =>
      savings({
        settings,
        tasks: tasks.chosen.length,
        quickTasks: tasks.set !== 'quick' ? tasks.ready.quick.tasks.length : 0,
        tries: triesNum,
        prices,
        maxUsd: maxBudgetUsd,
        minSettings: tasks.set === 'quick' ? 1 : 2,
        catalog: pricingCatalog,
        taskItems: tasks.chosen,
        quickTaskItems: tasks.set !== 'quick' ? tasks.ready.quick.tasks : undefined,
      }),
    [
      settings,
      tasks.chosen,
      tasks.set,
      tasks.ready.quick.tasks,
      triesNum,
      prices,
      maxBudgetUsd,
      pricingCatalog,
    ],
  );

  const affordableTasks =
    cost.priced > 0 && limitOk ? estimatedTasksPerModel(cost, tasks.chosen.length, limitUsd) : undefined;
  const overLimit =
    attempts > 0 && cost.priced > 0 && limitOk && costAgainstLimit(cost.usd, limitUsd).over !== null;
  const belowMinTasks =
    tasks.chosen.length >= MIN_AFFORDABLE_TASKS_PER_MODEL &&
    affordableTasks !== undefined &&
    affordableTasks < MIN_AFFORDABLE_TASKS_PER_MODEL;
  const needsPartial = overLimit || belowMinTasks;

  useEffect(() => {
    if (!needsPartial) setAllowPartial(false);
  }, [needsPartial]);

  const handleClose = () => {
    setAllowPartial(false);
    onClose();
  };

  const problem = tasks.opening
    ? 'Loading the tasks.'
    : startProblem({
        runnerReady: overview.runnerConfigured === true,
        gatewayReady: overview.gatewayLive === true,
        picked: settings.length,
        quick: tasks.set === 'quick',
        tasks: tasks.chosen.length,
        newSet: tasks.current.suiteId === null,
        limitUsd,
        maxUsd: maxBudgetUsd,
        reasonMissing,
        confirmMissing: mustConfirm && !confirmed,
        affordableTasks,
        allowPartial: needsPartial && allowPartial,
        budgetBlockedMessage: budgetBanner?.blockProblem ?? null,
      });

  const lines = useMemo(() => {
    const note = limitOk ? limitLine(cost, attempts, limitUsd) : null;
    return [proofLine(tasks.chosen), ...(note ? [note] : [])];
  }, [tasks.chosen, limitOk, cost, attempts, limitUsd, currency, rate]);

  function applyWay(way: Saving) {
    switch (way.kind) {
      case 'remove':
        setPicks((prev) => togglePick(prev, settingKey(way.setting)));
        break;
      case 'quick':
        tasks.choose('quick');
        break;
      case 'one_try':
        setTries('1');
        break;
      case 'raise':
        setLimit(String(way.limitUsd));
        break;
      case 'tasks':
        setEditingTasks(true);
        break;
    }
  }

  async function start() {
    setStarting(true);
    setError(null);
    let id = tasks.current.suiteId;
    try {
      if (!id && !tasks.current.logs) {
        id = findSameSuite(activeSuites, tasks.name, tasks.chosen)?.suiteId ?? null;
        if (id) tasks.keepSaved(id);
      }
      if (!id) {
        const saved = await createEvalSuite(
          {
            name: tasks.name,
            description: '',
            sourceMode: tasks.current.logs?.source ?? 'scratch',
            containsSocPrompt: hasPrompts,
            sourceBuId: null,
            expiresAt: null,
            cases: tasks.chosen.map(toCaseInput),
          },
          { accessReason: hasPrompts ? tasks.current.logs?.accessReason : undefined },
        );
        id = saved.suiteId;
        tasks.keepSaved(id);
        onSuiteSaved?.(saved);
      }
      const run = await createEvalRun({
        suiteId: id,
        settings,
        attempts: triesNum,
        maxBudgetUsd: limitUsd,
        acknowledgeExternalEgress: mustConfirm ? confirmed : undefined,
        ...(needsPartial && allowPartial ? { allowPartial: true } : {}),
      });
      onRunCreated(run);
      handleClose();
    } catch (err) {
      // The run was saved but its runner did not start. The page shows why and offers to try again.
      const failed = id ? await findFailedStart(err, id) : null;
      if (failed) {
        onRunCreated(failed);
        handleClose();
        return;
      }
      setError(err instanceof Error ? err.message : 'Please try again.');
    } finally {
      setStarting(false);
    }
  }

  return (
    <SlideOverDrawer
      open
      onClose={handleClose}
      title="New evaluation"
      subtitle="Click every model and effort level you want to compare."
      widthClass="max-w-3xl"
      testId="eval-run-launcher-drawer"
      footer={
        <LaunchBar
          models={gridModels}
          attempts={attempts}
          cost={cost}
          mostUsd={mostUsd}
          limit={limit}
          onLimit={setLimit}
          limitUsd={limitUsd}
          maxUsd={maxBudgetUsd}
          ways={ways}
          onWay={applyWay}
          lines={lines}
          problem={problem}
          starting={starting}
          showAllowPartial={needsPartial}
          allowPartial={needsPartial && allowPartial}
          onAllowPartial={setAllowPartial}
          onStart={() => void start()}
        />
      }
    >
      <div className="space-y-4">
        {!overview.runnerConfigured ? (
          <Callout tone="warn" testId="eval-launcher-no-runner" title="The test runner is not set up">
            You can prepare tasks now. To run them, see Operations &gt; Evaluation runner in the docs.
          </Callout>
        ) : !overview.gatewayLive ? (
          <Callout tone="warn" testId="eval-gateway-offline-callout" title="The Gateway is not connected">
            You can prepare tasks now and run them once it is back.
          </Callout>
        ) : null}
        {error ? (
          <Callout tone="bad" title="Could not start the run" alert>
            {error}
          </Callout>
        ) : null}
        {budgetBanner ? (
          <Callout
            tone={budgetBanner.severity === 'blocked' ? 'bad' : 'warn'}
            title={budgetBanner.title}
            alert={budgetBanner.severity === 'blocked'}
            testId="eval-budget-preflight-warning"
          >
            {budgetBanner.lines.map((line, idx) => (
              <p key={idx}>{line}</p>
            ))}
          </Callout>
        ) : null}

        <SettingsGrid
          models={gridModels}
          picks={picks}
          onPicks={setPicks}
          prices={prices}
          budgetCapped={budgetCapped}
          lastRun={lastRun}
          teamSetting={teamSetting}
          missing={initial.missing}
        />

        <div className={cn('grid grid-cols-1 gap-4', !editingTasks && 'sm:grid-cols-2')}>
          <TasksCard
            tasks={tasks}
            suites={activeSuites}
            editing={editingTasks}
            onEditing={setEditingTasks}
            canUsePrompts={overview.socReplayAvailable ?? (overview.socEnabled && overview.canUseSocLogs)}
            draftModelId={draftModelId}
            taskEstimates={taskEstimates}
            initialPanel={initialSourceMode === 'logs' ? 'work' : null}
            initialLogSource={initialLogSource}
            initialLogCandidates={initialLogCandidates}
          />

          <section
            aria-label="Tries per task"
            data-testid="eval-tries-card"
            className="min-w-0 rounded-xl border border-line bg-card p-4"
          >
            <h3 className="text-body font-semibold text-secondary-ink">Tries per task</h3>
            <Segmented
              label="Tries per task"
              testId="eval-attempts"
              className="mt-2.5"
              value={tries}
              onChange={setTries}
              options={[
                { id: '1', label: '1 to compare', testId: 'eval-attempts-1' },
                { id: '3', label: '3 to test reliability', testId: 'eval-attempts-3' },
              ]}
            />
            <p className="mt-2 text-small text-mid">
              To compare models, more tasks help more than more tries.
            </p>
          </section>
        </div>

        {settings.length > 0 && tasks.chosen.length > 0 && cost.priced > 0 ? (
          <EstimateBreakdown
            cost={cost}
            models={gridModels}
            taskCount={tasks.chosen.length}
            tries={triesNum}
          />
        ) : null}

        {needsReason && !editingTasks && tasks.current.logs ? (
          <label className="block">
            <span className="ledger-label">Why you need these prompts. This is recorded.</span>
            <input
              type="text"
              data-testid="eval-save-reason"
              value={tasks.current.logs.accessReason}
              onChange={(e) => tasks.giveReason(e.target.value)}
              className="ledger-input"
            />
          </label>
        ) : null}

        {mustConfirm ? (
          <Callout tone="warn" testId="eval-soc-external-egress-warning" title="Prompts would leave Google Cloud">
            <label className="mt-1 flex cursor-pointer items-start gap-2 text-small text-ink">
              <input
                type="checkbox"
                data-testid="eval-ack-external-egress"
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
                className="mt-0.5 size-4 rounded"
              />
              I checked our data rules. Send these redacted prompts to the models that run outside Google Cloud.
            </label>
          </Callout>
        ) : null}
      </div>
    </SlideOverDrawer>
  );
}

function EstimateBreakdown({
  cost,
  models,
  taskCount,
  tries,
}: {
  cost: ReturnType<typeof estimateRun>;
  models: ReturnType<typeof toGridModels>;
  taskCount: number;
  tries: number;
}) {
  const bySetting = cost.bySetting ?? [];
  const perTask = cost.perTask ?? [];
  const catalogCount = cost.catalogPriced ?? 0;
  const historyCount = cost.priced - catalogCount;
  const sourceNote =
    historyCount > 0 && catalogCount > 0
      ? 'Uses past runs and model list prices.'
      : catalogCount > 0
        ? 'Estimated from model list prices.'
        : 'Based on past runs.';
  const minCap = cost.minPerAttemptUsd ?? EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD;
  const maxCap = cost.maxPerAttemptUsd ?? EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD;
  const sameCap = Math.abs(maxCap - minCap) < 0.01;
  const capSummary = sameCap
    ? `Each attempt stops at ${usd(maxCap)} so one task cannot spend the whole limit.`
    : `Per-attempt limit scales by model: ${bySetting
        .slice(0, 4)
        .map((s) => `${settingName(models, s.setting)} ${usd(s.perAttemptCapUsd)}`)
        .join(', ')}${bySetting.length > 4 ? `, plus ${bySetting.length - 4} more` : ''}.`;

  return (
    <section
      aria-label="Cost breakdown"
      data-testid="eval-cost-breakdown"
      className="rounded-xl border border-line bg-paper/60 px-4 py-3 text-small"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-medium text-ink">
          Per-task estimate: about {usd((cost.perTaskAvgUsd ?? 0) * tries)} average across{' '}
          {pluralize(taskCount, 'task')} ({roughUsd(cost.usd)} total).
        </p>
        <span className="text-caption text-muted">{sourceNote}</span>
      </div>
      <p className="mt-1 text-caption text-mid" data-testid="eval-attempt-cap-note">
        {capSummary}
        {cost.unpriced > 0
          ? ` ${cost.unpriced} of ${cost.priced + cost.unpriced} selected ${cost.unpriced === 1 ? 'has' : 'have'} no listed price yet.`
          : ''}
      </p>
      {perTask.length > 0 ? (
        <details className="mt-2" data-testid="eval-per-task-details">
          <summary className="cursor-pointer text-caption font-semibold text-plot hover:underline">
            View per-task estimates
          </summary>
          <ul className="mt-2 max-h-44 divide-y divide-line overflow-y-auto rounded-lg border border-line bg-card">
            {perTask.map((item, idx) => (
              <li key={`${item.title}-${idx}`} className="flex items-center justify-between gap-3 px-3 py-1.5 text-caption">
                <span className="min-w-0 truncate text-ink">{item.title}</span>
                <span className="flex shrink-0 items-center gap-2.5 text-muted">
                  <span>{TASK_DIFFICULTY_LABELS[item.difficulty]}</span>
                  <span className="font-mono-tabular font-medium text-ink">{usd(item.totalUsd)}</span>
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
