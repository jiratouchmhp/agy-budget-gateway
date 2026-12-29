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
  findFailedStart,
  type EvalOverviewApiResponse,
} from '../../api/evals';
import { cn } from '../../utils/cn';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { Callout } from '../ui/Callout';
import { Segmented } from '../ui/KpiTabs';
import { LaunchBar } from './evaluations/LaunchBar';
import type { LogSource } from './evaluations/LogTasksPanel';
import { SettingsGrid } from './evaluations/SettingsGrid';
import { TasksCard } from './evaluations/TasksCard';
import {
  MIN_RUN_BUDGET_USD,
  estimateRun,
  findSameSuite,
  lastRunSettings,
  limitLine,
  offeredPicks,
  pastPrices,
  proofLine,
  savings,
  settingName,
  settingsOf,
  startProblem,
  testableModels,
  toCaseInput,
  toGridModels,
  togglePick,
  type GridModel,
  type Picks,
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

/** Two newest models at Medium, or their first offered level when Medium does not exist. */
function starterPicks(models: readonly GridModel[]): Picks {
  return new Set(
    models.slice(0, 2).map((model) =>
      settingKey({
        modelId: model.modelId,
        effort: model.levels.includes('medium') ? 'medium' : model.levels[0],
      }),
    ),
  );
}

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

  const gridModels = useMemo(
    () => toGridModels(testableModels(catalogModels, overview.activeModels ?? [])),
    [catalogModels, overview.activeModels],
  );
  const prices = useMemo(() => pastPrices(overview.costHistory ?? []), [overview.costHistory]);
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
    return { picks: starterPicks(gridModels), missing: 0 };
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
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const tasks = useLaunchTasks({ overview, initialSuiteId, initialTaskSet });

  const settings = useMemo(() => settingsOf(gridModels, picks), [gridModels, picks]);
  const triesNum = Number(tries);
  const attempts = settings.length * tasks.chosen.length * triesNum;
  const cost = useMemo(
    () => estimateRun(settings, tasks.chosen.length, triesNum, prices),
    [settings, tasks.chosen.length, triesNum, prices],
  );
  const limitUsd = Number(limit);
  const limitOk = limitUsd >= MIN_RUN_BUDGET_USD && limitUsd <= maxBudgetUsd;
  const mostUsd = Math.min(limitOk ? limitUsd : maxBudgetUsd, attempts * EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD);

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
      }),
    [settings, tasks.chosen.length, tasks.set, tasks.ready.quick.tasks.length, triesNum, prices, maxBudgetUsd],
  );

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
      });

  const lines = useMemo(() => {
    const note = limitOk ? limitLine(cost, attempts, limitUsd) : null;
    return [proofLine(tasks.chosen), ...(note ? [note] : [])];
  }, [tasks.chosen, limitOk, cost, attempts, limitUsd]);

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
        id = findSameSuite(overview.suites, tasks.name, tasks.chosen)?.suiteId ?? null;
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
      });
      onRunCreated(run);
      onClose();
    } catch (err) {
      // The run was saved but its runner did not start. The page shows why and offers to try again.
      const failed = id ? await findFailedStart(err, id) : null;
      if (failed) {
        onRunCreated(failed);
        onClose();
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
      onClose={onClose}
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

        <SettingsGrid
          models={gridModels}
          picks={picks}
          onPicks={setPicks}
          prices={prices}
          lastRun={lastRun}
          teamSetting={teamSetting}
          missing={initial.missing}
        />

        <div className={cn('grid grid-cols-1 gap-4', !editingTasks && 'sm:grid-cols-2')}>
          <TasksCard
            tasks={tasks}
            suites={overview.suites}
            editing={editingTasks}
            onEditing={setEditingTasks}
            canUsePrompts={overview.socReplayAvailable ?? (overview.socEnabled && overview.canUseSocLogs)}
            draftModelId={draftModelId}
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
