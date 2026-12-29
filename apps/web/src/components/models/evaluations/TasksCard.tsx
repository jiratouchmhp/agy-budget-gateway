import { useEffect, useId, useRef, useState } from 'react';
import { PencilLine, Plus, ScrollText } from 'lucide-react';
import type { EvalLogCandidate, EvalSuite } from '@agy/shared';
import { draftEvalTask } from '../../../api/evals';
import { cn } from '../../../utils/cn';
import { formatShortDate, pluralize } from '../../../utils/format';
import { useToast } from '../../ToastProvider';
import { Segmented } from '../../ui/KpiTabs';
import { prefersReducedMotion } from '../../ui/motion';
import { LogTasksPanel, type LogSource } from './LogTasksPanel';
import { TaskList } from './TaskList';
import { tasksLine, toDraft } from './launcherModel';
import type { LaunchSet, LaunchTasks } from './useLaunchTasks';

type Panel = 'describe' | 'work' | null;

/** Which tasks the run uses: one line, or the whole list to change it. */
export function TasksCard({
  tasks,
  suites,
  editing,
  onEditing,
  canUsePrompts,
  draftModelId,
  initialPanel = null,
  initialLogSource,
  initialLogCandidates,
  className,
}: {
  tasks: LaunchTasks;
  suites: readonly EvalSuite[];
  editing: boolean;
  onEditing: (open: boolean) => void;
  canUsePrompts: boolean;
  draftModelId?: string;
  initialPanel?: Panel;
  initialLogSource?: LogSource;
  initialLogCandidates?: readonly EvalLogCandidate[];
  className?: string;
}) {
  const { pushToast } = useToast();
  const { set, ready, own, current, chosen, opening } = tasks;
  const card = useRef<HTMLElement>(null);
  const listId = useId();
  const [panel, setPanel] = useState<Panel>(initialPanel);
  const [goal, setGoal] = useState('');
  const [drafting, setDrafting] = useState(false);

  // The list is long, so it starts at the top of the drawer.
  useEffect(() => {
    const scroller = card.current?.closest('.overflow-y-auto');
    if (!editing || !card.current || !scroller) return;
    scroller.scrollBy({
      top: card.current.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16,
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
  }, [editing]);

  const options: Array<{ id: LaunchSet; label: string; count: number; testId: string }> = [
    ...(ready.full.tasks.length > 0
      ? [{ id: 'full' as const, label: 'Full set', count: ready.full.tasks.length, testId: 'eval-set-full' }]
      : []),
    ...(ready.quick.tasks.length > 0
      ? [{ id: 'quick' as const, label: 'Quick check', count: ready.quick.tasks.length, testId: 'eval-set-quick' }]
      : []),
    ...(own
      ? [{ id: 'own' as const, label: 'Your selection', count: own.tasks.filter((t) => t.selected).length, testId: 'eval-set-own' }]
      : []),
  ];
  // Every run of a ready-made set saves a copy of it. Those are the choices above already.
  const saved = suites.filter(
    (s) =>
      !(['full', 'quick'] as const).some(
        (k) => s.name === ready[k].name && (s.cases?.length ?? s.caseCount) === ready[k].tasks.length,
      ),
  );

  function addBlankTask() {
    tasks.edit((prev) => [
      ...prev,
      {
        ...toDraft({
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
        edited: true,
      },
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
      tasks.edit((prev) => [...prev, { ...toDraft(made.case, 'draft'), edited: true, validation: made.validation ?? null }]);
      setGoal('');
      setPanel(null);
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

  const toggle = (next: Panel) => setPanel((now) => (now === next ? null : next));

  return (
    <section
      ref={card}
      aria-label="Tasks"
      data-testid="eval-tasks-card"
      className={cn('min-w-0 rounded-xl border border-line bg-card p-4', className)}
    >
      <h3 className="text-body font-semibold text-secondary-ink">Tasks</h3>
      {options.length > 1 ? (
        <Segmented label="Set of tasks" className="mt-2.5" value={set} onChange={tasks.choose} options={options} />
      ) : (
        <p className="mt-2.5 flex min-h-10 items-center text-lead font-semibold text-secondary-ink sm:min-h-[34px]">
          {pluralize(chosen.length, 'task')}
        </p>
      )}
      <p className="mt-2 text-small text-mid" data-testid="eval-tasks-line">
        {opening ? 'Loading the tasks…' : tasksLine(chosen, set)}{' '}
        <button
          type="button"
          data-testid="btn-change-tasks"
          aria-expanded={editing}
          aria-controls={editing ? listId : undefined}
          onClick={() => onEditing(!editing)}
          className="font-semibold whitespace-nowrap text-plot hover:underline"
        >
          {editing ? 'Close the list' : 'Change tasks'}
        </button>
      </p>

      {editing ? (
        <div id={listId} data-testid="eval-task-editor" className="anim-fade mt-4 space-y-3 border-t border-line pt-4">
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" data-testid="btn-add-custom-task" onClick={addBlankTask} className="ledger-btn-secondary ledger-btn-sm">
              <Plus className="size-3.5" aria-hidden="true" />
              Add your own
            </button>
            <button
              type="button"
              data-testid="btn-toggle-draft"
              aria-expanded={panel === 'describe'}
              onClick={() => toggle('describe')}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <PencilLine className="size-3.5" aria-hidden="true" />
              Describe a task
            </button>
            <button
              type="button"
              data-testid="btn-tasks-from-work"
              aria-expanded={panel === 'work'}
              onClick={() => toggle('work')}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <ScrollText className="size-3.5" aria-hidden="true" />
              Use your developers' work
            </button>
            {saved.length > 0 ? (
              <select
                aria-label="Use a saved set"
                data-testid="eval-saved-suite-select"
                value={set === 'own' ? (current.suiteId ?? '') : ''}
                disabled={opening !== null}
                onChange={(e) => e.target.value && void tasks.open(e.target.value)}
                className="ledger-input w-full! sm:ml-auto sm:min-h-[30px]! sm:w-[172px]! sm:py-0.5!"
              >
                <option value="">Use a saved set</option>
                {saved.map((s) => (
                  <option key={s.suiteId} value={s.suiteId}>
                    {s.name} ({s.cases?.length ?? s.caseCount ?? 0}), {formatShortDate(s.updatedAt)}
                  </option>
                ))}
              </select>
            ) : null}
          </div>

          {panel === 'describe' ? (
            <div data-testid="eval-draft-task-panel" className="anim-pop space-y-2.5 rounded-xl border border-accent-border bg-accent-subtle/40 p-3.5">
              <label className="block">
                <span className="ledger-label whitespace-normal!">What should the model do? A model writes the files and the test.</span>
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

          {panel === 'work' ? (
            <LogTasksPanel
              canUsePrompts={canUsePrompts}
              draftModelId={draftModelId}
              initialSource={initialLogSource}
              initialItems={initialLogCandidates}
              onTasks={(made) => {
                tasks.takeLogTasks(made);
                setPanel(null);
              }}
            />
          ) : null}

          {current.logs?.source === 'logs_soc' && !current.suiteId ? (
            <label className="block">
              <span className="ledger-label">Why you need these prompts. This is recorded.</span>
              <input
                type="text"
                data-testid="eval-save-reason"
                value={current.logs.accessReason}
                onChange={(e) => tasks.giveReason(e.target.value)}
                className="ledger-input"
              />
            </label>
          ) : null}

          {current.tasks.length > 0 ? (
            <TaskList
              tasks={current.tasks}
              onToggle={(id) =>
                tasks.edit((prev) => prev.map((t) => (t.localId === id ? { ...t, selected: !t.selected } : t)))
              }
              onToggleAll={(selected) => tasks.edit((prev) => prev.map((t) => ({ ...t, selected })))}
              onChange={(id, patch) =>
                tasks.edit((prev) =>
                  prev.map((t) => (t.localId === id ? { ...t, ...patch, edited: true, validation: null } : t)),
                )
              }
              onRemove={(id) => tasks.edit((prev) => prev.filter((t) => t.localId !== id))}
              onChecked={tasks.keepCheck}
            />
          ) : (
            <p className="rounded-xl border border-dashed border-line-strong px-4 py-6 text-center text-small text-muted">
              No tasks yet. Describe one or add your own.
            </p>
          )}

          <div className="flex flex-wrap items-end justify-between gap-3">
            {set === 'own' && !current.suiteId ? (
              <label className="block w-full sm:w-[280px]">
                <span className="ledger-label">Name of this set</span>
                <input
                  type="text"
                  data-testid="eval-suite-name-input"
                  value={current.name}
                  maxLength={160}
                  placeholder={tasks.name}
                  onChange={(e) => tasks.rename(e.target.value)}
                  className="ledger-input"
                />
              </label>
            ) : null}
            <button type="button" onClick={() => onEditing(false)} className="ledger-btn-secondary ml-auto">
              Done
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
