import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, ChevronDown, Trash2, XCircle } from 'lucide-react';
import { EVAL_JOB_TYPES, EVAL_JOB_TYPE_LABELS, isTestedCase, jobTypeFromCategory } from '@agy/shared';
import { validateEvalTask } from '../../../api/evals';
import { cn } from '../../../utils/cn';
import { pluralize } from '../../../utils/format';
import { useToast } from '../../ToastProvider';
import { Chip } from '../../ui/Chip';
import type { TaskDraft } from './launcherModel';

const LANGUAGES: Record<string, string> = { typescript: 'TypeScript', javascript: 'JavaScript', python: 'Python', sql: 'SQL', go: 'Go' };

/** The tasks of the next run. Each can be left out, read, changed or checked for free. */
export function TaskList({
  tasks,
  onToggle,
  onToggleAll,
  onChange,
  onRemove,
  onChecked,
}: {
  tasks: readonly TaskDraft[];
  onToggle: (localId: string) => void;
  onToggleAll?: (selected: boolean) => void;
  onChange: (localId: string, patch: Partial<TaskDraft>) => void;
  onRemove: (localId: string) => void;
  onChecked: (localId: string, validation: TaskDraft['validation']) => void;
}) {
  const { pushToast } = useToast();
  const [openId, setOpenId] = useState<string | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const toggleAllRef = useRef<HTMLInputElement>(null);
  const selectedCount = tasks.filter((t) => t.selected).length;
  const allSelected = tasks.length > 0 && selectedCount === tasks.length;
  const someSelected = selectedCount > 0 && !allSelected;

  useEffect(() => {
    if (toggleAllRef.current) toggleAllRef.current.indeterminate = someSelected;
  }, [someSelected]);

  async function check(task: TaskDraft) {
    setChecking(task.localId);
    try {
      const result = await validateEvalTask({
        title: task.title,
        language: task.language ?? 'typescript',
        executionMode: task.executionMode ?? 'agent_workspace',
        workspaceFiles: task.workspaceFiles ?? [],
        testCode: task.testCode ?? null,
        allowedPackages: task.allowedPackages ?? [],
        schemaColumns: task.schemaColumns,
      });
      onChecked(task.localId, result);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not check the task',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setChecking(null);
    }
  }

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-card">
      {onToggleAll && tasks.length > 1 ? (
        <label className="flex cursor-pointer items-center gap-3 border-b border-line bg-head px-3.5 py-2 text-caption font-medium text-mid">
          <input
            ref={toggleAllRef}
            type="checkbox"
            data-testid="eval-tasks-toggle-all"
            aria-label={allSelected ? 'Clear all tasks' : 'Select all tasks'}
            checked={allSelected}
            onChange={() => onToggleAll(!allSelected)}
            className="size-4 shrink-0 rounded accent-[var(--plot-fill)]"
          />
          <span>
            {selectedCount} of {tasks.length} selected
          </span>
        </label>
      ) : null}
      <ul className="divide-y divide-line" data-testid="eval-task-list">
      {tasks.map((task) => {
        const open = openId === task.localId;
        const tests = task.hiddenTests?.length || task.hiddenTestCount || 0;
        return (
          <li key={task.localId} data-testid={`eval-task-${task.localId}`}>
            <div className="flex items-center gap-3 px-3.5 py-2.5">
              <input
                type="checkbox"
                aria-label={`Include ${task.title}`}
                checked={task.selected}
                onChange={() => onToggle(task.localId)}
                className="size-4 shrink-0 rounded accent-[var(--plot-fill)]"
              />
              <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpenId(open ? null : task.localId)}
                className={cn('flex min-w-0 flex-1 items-center gap-2.5 text-left', !task.selected && 'opacity-60')}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-small font-semibold text-ink">{task.title}</span>
                  <span className="block truncate text-caption text-muted">
                    {EVAL_JOB_TYPE_LABELS[jobTypeFromCategory(task.category)]}
                    {' · '}
                    {LANGUAGES[task.language ?? 'typescript'] ?? task.language}
                    {tests > 0 ? ` · ${pluralize(tests, 'hidden test file')}` : ''}
                    {task.executionMode === 'single_shot' ? ' · Past prompt' : ''}
                    {isTestedCase(task) ? '' : ' · Not tested'}
                  </span>
                </span>
                {task.validation ? (
                  <Chip
                    tone={task.validation.compilePassed && task.validation.baselineFailsAsExpected ? 'good' : 'warn'}
                    icon={task.validation.compilePassed && task.validation.baselineFailsAsExpected ? CheckCircle2 : XCircle}
                  >
                    {!task.validation.compilePassed
                      ? 'Does not build'
                      : task.validation.baselineFailsAsExpected
                        ? 'Ready'
                        : 'Tests already pass'}
                  </Chip>
                ) : null}
                <ChevronDown
                  aria-hidden="true"
                  className={cn('size-4 shrink-0 text-muted transition-transform duration-150', open && 'rotate-180')}
                />
              </button>
            </div>

            {open ? (
              <div className="space-y-3 border-t border-line bg-paper/70 p-3.5">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_190px]">
                  <label className="block">
                    <span className="ledger-label">Title</span>
                    <input
                      type="text"
                      value={task.title}
                      onChange={(e) => onChange(task.localId, { title: e.target.value })}
                      className="ledger-input"
                    />
                  </label>
                  <label className="block">
                    <span className="ledger-label">Job type</span>
                    <select
                      value={jobTypeFromCategory(task.category)}
                      onChange={(e) => onChange(task.localId, { category: e.target.value })}
                      className="ledger-input"
                    >
                      {EVAL_JOB_TYPES.map((job) => (
                        <option key={job} value={job}>
                          {EVAL_JOB_TYPE_LABELS[job]}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="block">
                  <span className="ledger-label">What the model is asked to do</span>
                  <textarea
                    rows={5}
                    value={task.promptText}
                    onChange={(e) => onChange(task.localId, { promptText: e.target.value })}
                    className="ledger-input"
                  />
                </label>
                {(task.workspaceFiles?.length ?? 0) > 0 ? (
                  <details className="rounded-lg border border-line bg-card">
                    <summary className="cursor-pointer px-3 py-2 text-small font-medium text-ink">
                      {pluralize(task.workspaceFiles!.length, 'starting file')}
                    </summary>
                    {task.workspaceFiles!.map((f) => (
                      <div key={f.path} className="border-t border-line">
                        <p className="px-3 pt-2 text-caption font-medium text-mid">{f.path}</p>
                        <pre className="max-h-48 overflow-auto px-3 pt-1 pb-2.5 text-caption text-ink">{f.content}</pre>
                      </div>
                    ))}
                  </details>
                ) : null}
                {tests === 0 && task.executionMode !== 'single_shot' ? (
                  <label className="block">
                    <span className="ledger-label">Test that decides if it is solved</span>
                    <textarea
                      rows={5}
                      value={task.testCode ?? ''}
                      onChange={(e) => onChange(task.localId, { testCode: e.target.value })}
                      className="ledger-input font-code text-caption"
                    />
                  </label>
                ) : null}
                {task.validation?.error ? <p className="text-small text-bad">{task.validation.error}</p> : null}
                <div className="flex justify-between gap-2">
                  {task.testCode && tests === 0 ? (
                    <button
                      type="button"
                      aria-busy={checking === task.localId}
                      disabled={checking !== null}
                      onClick={() => void check(task)}
                      className="ledger-btn-secondary ledger-btn-sm"
                    >
                      Check this task (free)
                    </button>
                  ) : (
                    <span />
                  )}
                  {tasks.length > 1 ? (
                    <button
                      type="button"
                      onClick={() => onRemove(task.localId)}
                      className="inline-flex items-center gap-1.5 rounded-lg px-2 text-small font-medium text-bad hover:bg-bad-soft"
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      Remove
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </li>
        );
      })}
      </ul>
    </div>
  );
}
