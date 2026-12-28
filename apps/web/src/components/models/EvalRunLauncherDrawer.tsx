import { useMemo, useState } from 'react';
import {
  EVAL_DEFAULT_MAX_BUDGET_USD,
  EVAL_HARD_MAX_BUDGET_USD,
  EVAL_MAX_SETTINGS,
  compareModelsNewestFirst,
  isModelSelectableForRouting,
  isTestedCase,
  type EvalLogCandidate,
  type EvalRunDetail,
  type EvalSetting,
  type EvalSuite,
  type ModelCatalogEntry,
} from '@agy/shared';
import { ArrowLeft, ArrowRight, FlaskConical, PencilLine, Play, Plus, ScrollText } from 'lucide-react';
import {
  createEvalRun,
  createEvalSuite,
  draftEvalTask,
  findFailedStart,
  type EvalOverviewApiResponse,
} from '../../api/evals';
import { formatCurrency, pluralize } from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { Callout } from '../ui/Callout';
import { Choices } from '../ui/Choices';
import { egressOf } from './catalog/modelText';
import { LogTasksPanel, type LogSource } from './evaluations/LogTasksPanel';
import { SettingsStep, type AttemptChoice, type Efforts } from './evaluations/SettingsStep';
import { TaskList } from './evaluations/TaskList';
import {
  MIN_RUN_BUDGET_USD,
  effortChoices,
  findSameSuite,
  toCaseInput,
  toDraft,
  untestedNote,
  usualEfforts,
  type TaskDraft,
} from './evaluations/launcherModel';

export interface EvalRunLauncherDrawerProps {
  open: boolean;
  onClose: () => void;
  overview: EvalOverviewApiResponse;
  catalogModels: readonly ModelCatalogEntry[];
  initialSourceMode?: 'logs' | 'scratch';
  initialStep?: 1 | 2;
  initialSuiteId?: string | null;
  initialLogSource?: LogSource;
  initialLogCandidates?: readonly EvalLogCandidate[];
  initialAttempts?: AttemptChoice;
  initialEfforts?: Efforts;
  onRunCreated: (detail: EvalRunDetail) => void;
  onSuiteSaved?: (suite: EvalSuite) => void;
}

const STARTER_NAME = 'Starter tasks';

/** Two steps: choose the tasks, then the models and effort levels to compare. The run itself goes on the page. */
export function EvalRunLauncherDrawer(props: EvalRunLauncherDrawerProps) {
  // Mounted anew each time, so it always opens with fresh choices.
  return props.open ? <Launcher {...props} /> : null;
}

function Launcher({
  onClose,
  overview,
  catalogModels,
  initialSourceMode = 'scratch',
  initialStep = 1,
  initialSuiteId = null,
  initialLogSource,
  initialLogCandidates,
  initialAttempts = '3',
  initialEfforts,
  onRunCreated,
  onSuiteSaved,
}: EvalRunLauncherDrawerProps) {
  const { pushToast } = useToast();
  const maxBudgetUsd = overview.evalHardMaxBudgetUsd || EVAL_HARD_MAX_BUDGET_USD;
  const draftModelId = overview.defaultJudgeModelId ?? undefined;
  const firstSuite = overview.suites.find((s) => s.suiteId === initialSuiteId && s.cases?.length) ?? null;

  const [step, setStep] = useState<1 | 2>(initialStep);
  const [source, setSource] = useState<'logs' | 'scratch'>(initialSourceMode);
  const [tasks, setTasks] = useState<TaskDraft[]>(() =>
    (firstSuite?.cases ?? overview.starterKitCases ?? []).map((c) => toDraft(c)),
  );
  const [name, setName] = useState(firstSuite?.name ?? STARTER_NAME);
  /** Set while the tasks are exactly those of a saved set, so it is reused instead of copied. */
  const [suiteId, setSuiteId] = useState<string | null>(firstSuite?.suiteId ?? null);
  const [logs, setLogs] = useState<{ source: LogSource; accessReason: string } | null>(
    firstSuite && firstSuite.sourceMode !== 'scratch' ? { source: firstSuite.sourceMode, accessReason: '' } : null,
  );
  const [describing, setDescribing] = useState(false);
  const [goal, setGoal] = useState('');
  const [drafting, setDrafting] = useState(false);

  const models = useMemo(() => {
    const all = catalogModels.length > 0 ? catalogModels : (overview.activeModels ?? []);
    const usable = all.filter((m) => isModelSelectableForRouting(m));
    return [...(usable.length > 0 ? usable : all.filter((m) => m.enabled))].sort(compareModelsNewestFirst);
  }, [catalogModels, overview.activeModels]);
  const [efforts, setEfforts] = useState<Efforts>(
    () => initialEfforts ?? Object.fromEntries(models.slice(0, 2).map((m) => [m.modelId, usualEfforts(m)])),
  );
  const [attempts, setAttempts] = useState<AttemptChoice>(initialAttempts);
  const [budget, setBudget] = useState(() =>
    String(
      Math.min(maxBudgetUsd, Math.max(MIN_RUN_BUDGET_USD, overview.evalDefaultMaxBudgetUsd || EVAL_DEFAULT_MAX_BUDGET_USD)),
    ),
  );
  const [confirmed, setConfirmed] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const chosenTasks = tasks.filter((t) => t.selected);
  const settings: EvalSetting[] = models.flatMap((m) =>
    effortChoices(m)
      .filter((effort) => efforts[m.modelId]?.includes(effort))
      .map((effort) => ({ modelId: m.modelId, effort })),
  );
  const hasPrompts = logs?.source === 'logs_soc';
  const mustConfirm =
    hasPrompts && models.some((m) => efforts[m.modelId] && egressOf(m) === 'external_egress');
  /** Saving a new copy of past prompts is recorded with a reason. */
  const needsReason = hasPrompts && !suiteId;
  const cap = Number(budget);
  const canStart =
    overview.runnerConfigured &&
    overview.gatewayLive &&
    chosenTasks.length > 0 &&
    settings.length >= 2 &&
    settings.length <= EVAL_MAX_SETTINGS &&
    cap >= MIN_RUN_BUDGET_USD &&
    cap <= maxBudgetUsd &&
    (!mustConfirm || confirmed) &&
    (!needsReason || (logs?.accessReason.trim().length ?? 0) >= 6);

  /** Any change makes this a new set of tasks. */
  function edit(change: (prev: TaskDraft[]) => TaskDraft[]) {
    setSuiteId(null);
    setTasks(change);
  }

  function openSuite(id: string) {
    const suite = overview.suites.find((s) => s.suiteId === id);
    setLogs(suite && suite.sourceMode !== 'scratch' ? { source: suite.sourceMode, accessReason: '' } : null);
    setName(suite?.name ?? STARTER_NAME);
    setSuiteId(suite?.suiteId ?? null);
    setTasks((suite?.cases ?? overview.starterKitCases ?? []).map((c) => toDraft(c)));
  }

  function addBlankTask() {
    edit((prev) => [
      ...prev,
      toDraft({
        title: `My task ${prev.length + 1}`,
        category: 'bug_fix',
        language: 'typescript',
        executionMode: 'agent_workspace',
        promptText: 'Fix the function in src/index.ts so that every test passes.',
        workspaceFiles: [
          { path: 'package.json', content: '{\n  "name": "my-task",\n  "version": "1.0.0"\n}\n' },
          { path: 'src/index.ts', content: 'export function solve(input: string): string {\n  return input;\n}\n' },
        ],
        testCode:
          'const mod = require("./src/index");\nif (mod.solve("hello") !== "HELLO") throw new Error("Expected uppercase output");\n',
        allowedPackages: [],
        expectedTools: [],
        baseline: null,
      }),
    ]);
  }

  async function draftTask() {
    setDrafting(true);
    try {
      const made = await draftEvalTask({
        mode: 'scratch',
        goal: goal.trim(),
        language: 'typescript',
        category: 'other',
        executionMode: 'agent_workspace',
        modelId: draftModelId,
      });
      edit((prev) => [...prev, { ...toDraft(made.case, 'draft'), validation: made.validation ?? null }]);
      setGoal('');
      setDescribing(false);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not write the task',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setDrafting(false);
    }
  }

  async function start() {
    setStarting(true);
    setError(null);
    let id = suiteId;
    try {
      if (!id && !logs) {
        id = findSameSuite(overview.suites, name.trim() || STARTER_NAME, chosenTasks)?.suiteId ?? null;
        setSuiteId(id);
      }
      if (!id) {
        const saved = await createEvalSuite(
          {
            name: name.trim() || STARTER_NAME,
            description: '',
            sourceMode: logs?.source ?? 'scratch',
            containsSocPrompt: hasPrompts,
            sourceBuId: null,
            expiresAt: null,
            cases: chosenTasks.map(toCaseInput),
          },
          { accessReason: hasPrompts ? logs?.accessReason : undefined },
        );
        id = saved.suiteId;
        setSuiteId(id);
        onSuiteSaved?.(saved);
      }
      const run = await createEvalRun({
        suiteId: id,
        settings,
        attempts: Number(attempts),
        maxBudgetUsd: cap,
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
      subtitle={step === 1 ? 'Step 1 of 2: tasks' : 'Step 2 of 2: models and effort'}
      widthClass="max-w-2xl"
      testId="eval-run-launcher-drawer"
      footer={
        step === 1 ? (
          <>
            <span className="mr-auto text-small text-mid">{pluralize(chosenTasks.length, 'task')} chosen</span>
            <button type="button" onClick={onClose} className="ledger-btn-secondary">
              Cancel
            </button>
            <button
              type="button"
              data-testid="btn-eval-next-step"
              disabled={chosenTasks.length === 0}
              onClick={() => setStep(2)}
              className="ledger-btn-primary"
            >
              Next
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </button>
          </>
        ) : (
          <>
            <button type="button" data-testid="btn-eval-prev-step" onClick={() => setStep(1)} className="ledger-btn-secondary">
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              Tasks
            </button>
            <span className="mr-auto text-small text-mid" data-testid="eval-attempt-total">
              {pluralize(chosenTasks.length * settings.length * Number(attempts), 'attempt')}{cap > 0 ? `, up to ${formatCurrency(cap, 0)}` : ''}
            </span>
            <button
              type="button"
              data-testid="btn-launch-eval-run"
              aria-busy={starting}
              disabled={starting || !canStart}
              onClick={() => void start()}
              className="ledger-btn-primary"
            >
              {starting ? null : <Play className="size-3.5" aria-hidden="true" />}
              {starting ? 'Starting…' : 'Start run'}
            </button>
          </>
        )
      }
    >
      <div className="space-y-5">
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

        {step === 1 ? (
          <div className="space-y-5" data-testid="eval-launcher-step-1">
            <Choices
              label="Where the tasks come from"
              value={source}
              onChange={(next) => {
                setSource(next);
                if (next === 'scratch' && logs) openSuite('');
              }}
              options={[
                {
                  id: 'scratch',
                  label: STARTER_NAME,
                  detail: 'Ready-made tasks with hidden tests. You can add your own.',
                  icon: FlaskConical,
                  testId: 'eval-choice-scratch',
                },
                {
                  id: 'logs',
                  label: "Your developers' work",
                  detail: 'New tasks like the ones your teams do.',
                  icon: ScrollText,
                  testId: 'eval-choice-logs',
                },
              ]}
            />

            {source === 'logs' ? (
              <LogTasksPanel
                canUsePrompts={overview.socReplayAvailable ?? (overview.socEnabled && overview.canUseSocLogs)}
                draftModelId={draftModelId}
                initialSource={initialLogSource}
                initialItems={initialLogCandidates}
                onTasks={(made) => {
                  edit(() => made.tasks);
                  setName(made.name);
                  setLogs({ source: made.source, accessReason: made.accessReason });
                }}
              />
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="ledger-label">Name</span>
                <input
                  type="text"
                  data-testid="eval-suite-name-input"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setSuiteId(null);
                  }}
                  className="ledger-input"
                />
              </label>
              {overview.suites.length > 0 ? (
                <label className="block">
                  <span className="ledger-label">Use a saved set</span>
                  <select
                    data-testid="eval-saved-suite-select"
                    value={suiteId ?? ''}
                    onChange={(e) => openSuite(e.target.value)}
                    className="ledger-input"
                  >
                    <option value="">Starter tasks</option>
                    {overview.suites.map((s) => (
                      <option key={s.suiteId} value={s.suiteId}>
                        {s.name} ({pluralize(s.cases?.length ?? s.caseCount ?? 0, 'task')})
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>

            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-body font-semibold text-secondary-ink">
                  Tasks <span className="font-normal text-muted">{chosenTasks.length} of {tasks.length}</span>
                </h3>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    data-testid="btn-toggle-draft"
                    aria-expanded={describing}
                    onClick={() => setDescribing((v) => !v)}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    <PencilLine className="size-3.5" aria-hidden="true" />
                    Describe a task
                  </button>
                  <button type="button" data-testid="btn-add-custom-task" onClick={addBlankTask} className="ledger-btn-secondary ledger-btn-sm">
                    <Plus className="size-3.5" aria-hidden="true" />
                    Add your own
                  </button>
                </div>
              </div>
              {describing ? (
                <div data-testid="eval-draft-task-panel" className="space-y-2.5 rounded-xl border border-accent-border bg-accent-subtle/40 p-3.5">
                  <label className="block">
                    <span className="ledger-label">What should the model do? A model writes the files and the test.</span>
                    <textarea
                      rows={3}
                      data-testid="eval-draft-goal-input"
                      value={goal}
                      onChange={(e) => setGoal(e.target.value)}
                      placeholder="For example, add retries with a growing delay to our HTTP client"
                      className="ledger-input"
                    />
                  </label>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      aria-busy={drafting}
                      disabled={drafting || goal.trim().length < 5}
                      onClick={() => void draftTask()}
                      className="ledger-btn-primary ledger-btn-sm"
                    >
                      Write the task
                    </button>
                  </div>
                </div>
              ) : null}
              {tasks.length > 0 ? (
                <TaskList
                  tasks={tasks}
                  onToggle={(id) => edit((prev) => prev.map((t) => (t.localId === id ? { ...t, selected: !t.selected } : t)))}
                  onChange={(id, patch) =>
                    edit((prev) => prev.map((t) => (t.localId === id ? { ...t, ...patch, validation: null } : t)))
                  }
                  onRemove={(id) => edit((prev) => prev.filter((t) => t.localId !== id))}
                  onChecked={(id, validation) =>
                    setTasks((prev) => prev.map((t) => (t.localId === id ? { ...t, validation } : t)))
                  }
                />
              ) : (
                <p className="rounded-xl border border-dashed border-line-strong px-4 py-6 text-center text-small text-muted">
                  No tasks yet. Describe one or add your own.
                </p>
              )}
            </div>
          </div>
        ) : (
          <>
            <SettingsStep
              models={models}
              efforts={efforts}
              onEfforts={setEfforts}
              settings={settings}
              tasks={chosenTasks.length}
              testedTasks={chosenTasks.filter((t) => isTestedCase(t)).length}
              untestedText={untestedNote(chosenTasks)}
              attempts={attempts}
              onAttempts={setAttempts}
              budget={budget}
              onBudget={setBudget}
              maxBudgetUsd={maxBudgetUsd}
              history={overview.costHistory ?? []}
            />
            {needsReason && logs ? (
              <label className="block">
                <span className="ledger-label">Why you need these prompts. This is recorded.</span>
                <input
                  type="text"
                  data-testid="eval-save-reason"
                  value={logs.accessReason}
                  onChange={(e) => setLogs({ ...logs, accessReason: e.target.value })}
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
          </>
        )}
      </div>
    </SlideOverDrawer>
  );
}
