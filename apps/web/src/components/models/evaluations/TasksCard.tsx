import { useEffect, useId, useRef, useState, type ChangeEvent } from 'react';
import { FilePlus2, PencilLine, Plus, ScrollText, Upload, X } from 'lucide-react';
import {
  EVAL_JOB_TYPES,
  EVAL_JOB_TYPE_LABELS,
  type EvalLogCandidate,
  type EvalSuite,
  type EvalWorkspaceFile,
} from '@agy/shared';
import { draftEvalTask } from '../../../api/evals';
import { cn } from '../../../utils/cn';
import { formatShortDate, pluralize } from '../../../utils/format';
import { useToast } from '../../ToastProvider';
import { Segmented } from '../../ui/KpiTabs';
import { prefersReducedMotion } from '../../ui/motion';
import { SearchableSelect } from '../../ui/SearchableSelect';
import { LogTasksPanel, type LogSource } from './LogTasksPanel';
import { TaskList, mergeTaskFiles, readSelectedFiles } from './TaskList';
import {
  MAX_TASK_FILES,
  formatFileBytes,
  inferEvalTestRunner,
  tasksLine,
  toDraft,
  utf8ByteLength,
  type TaskDraft,
} from './launcherModel';
import type { LaunchSet, LaunchTasks } from './useLaunchTasks';

type Panel = 'describe' | 'work' | 'upload' | 'paste' | null;

/** Example check wrapped in `test(...)` so a right answer counts as 1 of 1 passed. */
export const EXAMPLE_TASK_TEST_CODE = [
  "test('returns uppercase output', () => {",
  '  const mod = require("./src/index");',
  '  if (mod.solve("hello") !== "HELLO") {',
  '    throw new Error("Expected uppercase output");',
  '  }',
  '});',
  '',
].join('\n');

/** Creates a starter custom task draft with a working example test block. */
export function createBlankTaskDraft(nextNumber: number): TaskDraft {
  return {
    ...toDraft({
      title: `My task ${nextNumber}`,
      category: 'bug_fix',
      language: 'typescript',
      executionMode: 'agent_workspace',
      promptText: 'Fix the function in src/index.ts so that every test passes.',
      workspaceFiles: [
        { path: 'package.json', content: '{\n  "name": "my-task",\n  "version": "1.0.0"\n}\n' },
        { path: 'src/index.ts', content: 'export function solve(input: string): string {\n  return input;\n}\n' },
      ],
      testCode: EXAMPLE_TASK_TEST_CODE,
      allowedPackages: [],
      expectedTools: [],
      baseline: null,
    }),
    edited: true,
  };
}

function inferLanguageFromPaths(files: ReadonlyArray<{ path: string }>, current: string): string {
  if (files.some((f) => /\.py$/i.test(f.path))) return 'python';
  if (files.some((f) => /\.tsx?$/i.test(f.path))) return 'typescript';
  if (files.some((f) => /\.[cm]?jsx?$/i.test(f.path))) return 'javascript';
  return current;
}

/** Which tasks the run uses: one line, or the whole list to change it. */
export function TasksCard({
  tasks,
  suites,
  editing,
  onEditing,
  canUsePrompts,
  draftModelId,
  taskEstimates,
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
  /** Optional estimated cost per selected task, keyed by `localId`. */
  taskEstimates?: ReadonlyMap<string, number>;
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
  const [focusTaskId, setFocusTaskId] = useState<string | null>(null);
  const [goal, setGoal] = useState('');
  const [drafting, setDrafting] = useState(false);

  // Own-code upload / paste form state
  const [ownTitle, setOwnTitle] = useState('');
  const [ownLanguage, setOwnLanguage] = useState('typescript');
  const [ownLanguagePinned, setOwnLanguagePinned] = useState(false);
  const [ownCategory, setOwnCategory] = useState('bug_fix');
  const [ownPrompt, setOwnPrompt] = useState('');
  const [ownStarterFiles, setOwnStarterFiles] = useState<EvalWorkspaceFile[]>([]);
  const [ownTestFiles, setOwnTestFiles] = useState<EvalWorkspaceFile[]>([]);
  const [pasteKind, setPasteKind] = useState<'starter' | 'test'>('starter');
  const [pastePath, setPastePath] = useState('');
  const [pasteContent, setPasteContent] = useState('');
  const [ownError, setOwnError] = useState<string | null>(null);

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
      !s.archivedAt &&
      !(['full', 'quick'] as const).some(
        (k) => s.name === ready[k].name && (s.cases?.length ?? s.caseCount) === ready[k].tasks.length,
      ),
  );

  function addBlankTask() {
    const draft = createBlankTaskDraft(current.tasks.length + 1);
    tasks.edit((prev) => [...prev, draft]);
    setFocusTaskId(draft.localId);
  }

  function resetOwnForm() {
    setOwnTitle('');
    setOwnLanguage('typescript');
    setOwnLanguagePinned(false);
    setOwnCategory('bug_fix');
    setOwnPrompt('');
    setOwnStarterFiles([]);
    setOwnTestFiles([]);
    setPasteKind('starter');
    setPastePath('');
    setPasteContent('');
    setOwnError(null);
  }

  function addOwnIncoming(
    bucket: 'starter' | 'test',
    incoming: ReadonlyArray<{ rawPath: string; content: string }>,
    preErrors: readonly string[] = [],
  ): boolean {
    const { added, errors } = mergeTaskFiles(incoming, ownStarterFiles, ownTestFiles, bucket);
    const allErrors = [...preErrors, ...errors];
    setOwnError(allErrors.length > 0 ? allErrors.join(' ') : null);
    if (added.length === 0) return false;
    const nextStarter = bucket === 'starter' ? [...ownStarterFiles, ...added] : ownStarterFiles;
    const nextTests = bucket === 'test' ? [...ownTestFiles, ...added] : ownTestFiles;
    if (bucket === 'starter') setOwnStarterFiles(nextStarter);
    else setOwnTestFiles(nextTests);
    if (!ownLanguagePinned) {
      setOwnLanguage(inferLanguageFromPaths([...nextStarter, ...nextTests], ownLanguage));
    }
    return true;
  }

  async function handleOwnUpload(bucket: 'starter' | 'test', e: ChangeEvent<HTMLInputElement>) {
    const list = e.target.files;
    if (!list || list.length === 0) return;
    try {
      const { items, errors } = await readSelectedFiles(list);
      addOwnIncoming(bucket, items, errors);
    } catch (err) {
      setOwnError(err instanceof Error ? err.message : 'Could not read the selected files.');
    } finally {
      e.target.value = '';
    }
  }

  function handleOwnPasteAdd() {
    if (addOwnIncoming(pasteKind, [{ rawPath: pastePath, content: pasteContent }])) {
      setPastePath('');
      setPasteContent('');
    }
  }

  function submitOwnTask() {
    const title = ownTitle.trim();
    const promptText = ownPrompt.trim();
    if (!title) {
      setOwnError('Enter a title for this task.');
      return;
    }
    if (!promptText) {
      setOwnError('Say what the model should do.');
      return;
    }
    if (ownStarterFiles.length === 0) {
      setOwnError('Add at least one starting file.');
      return;
    }
    const runner = ownTestFiles.length > 0 ? inferEvalTestRunner(ownTestFiles, ownLanguage) : null;
    const draft: TaskDraft = {
      ...toDraft({
        title,
        category: ownCategory,
        language: ownLanguage,
        executionMode: 'agent_workspace',
        promptText,
        workspaceFiles: ownStarterFiles,
        hiddenTests: ownTestFiles.length > 0 ? ownTestFiles : undefined,
        testRunner: runner,
        testCode: null,
        allowedPackages: [],
        expectedTools: [],
        baseline: null,
      }),
      edited: true,
      hasCustomTestFiles: ownTestFiles.length > 0,
    };
    tasks.edit((prev) => [...prev, draft]);
    setFocusTaskId(draft.localId);
    resetOwnForm();
    setPanel(null);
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

  const toggle = (next: Panel) => {
    setOwnError(null);
    setPanel((now) => (now === next ? null : next));
  };

  const ownPanelOpen = panel === 'upload' || panel === 'paste';
  const totalOwnFiles = ownStarterFiles.length + ownTestFiles.length;
  const totalOwnBytes =
    ownStarterFiles.reduce((s, f) => s + utf8ByteLength(f.content), 0) +
    ownTestFiles.reduce((s, f) => s + utf8ByteLength(f.content), 0);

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
              data-testid="btn-toggle-upload-files"
              aria-expanded={panel === 'upload'}
              onClick={() => toggle('upload')}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <Upload className="size-3.5" aria-hidden="true" />
              Upload files
            </button>
            <button
              type="button"
              data-testid="btn-toggle-paste-files"
              aria-expanded={panel === 'paste'}
              onClick={() => toggle('paste')}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <FilePlus2 className="size-3.5" aria-hidden="true" />
              Paste files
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
              <SearchableSelect
                ariaLabel="Use a saved set"
                testId="eval-saved-suite-select"
                value={set === 'own' ? (current.suiteId ?? '') : ''}
                disabled={opening !== null}
                placeholder="Use a saved set"
                searchPlaceholder="Search saved sets..."
                onChange={(nextId) => {
                  if (nextId) void tasks.open(nextId);
                }}
                options={saved.map((s) => ({
                  value: s.suiteId,
                  label: s.name,
                  hint: `${s.cases?.length ?? s.caseCount ?? 0} tasks · ${formatShortDate(s.updatedAt)}`,
                  searchText: s.suiteId,
                }))}
                className="w-full sm:ml-auto sm:w-[196px]"
              />
            ) : null}
          </div>

          {ownPanelOpen ? (
            <div
              data-testid="eval-own-files-panel"
              className="anim-pop space-y-3 rounded-xl border border-accent-border bg-accent-subtle/40 p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-small font-semibold text-secondary-ink">Add a task from your own code</p>
                <Segmented
                  label="How to add files"
                  value={panel}
                  onChange={(next) => {
                    setOwnError(null);
                    setPanel(next);
                  }}
                  options={[
                    { id: 'upload', label: 'Upload files', testId: 'eval-own-mode-upload' },
                    { id: 'paste', label: 'Paste files', testId: 'eval-own-mode-paste' },
                  ]}
                />
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_140px_170px]">
                <label className="block">
                  <span className="ledger-label">Title</span>
                  <input
                    type="text"
                    data-testid="eval-own-title-input"
                    value={ownTitle}
                    onChange={(e) => setOwnTitle(e.target.value)}
                    placeholder="For example, fix date rounding"
                    className="ledger-input"
                  />
                </label>
                <label className="block">
                  <span className="ledger-label">Language</span>
                  <select
                    data-testid="eval-own-language-select"
                    value={ownLanguage}
                    onChange={(e) => {
                      setOwnLanguage(e.target.value);
                      setOwnLanguagePinned(true);
                    }}
                    className="ledger-input"
                  >
                    <option value="typescript">TypeScript</option>
                    <option value="javascript">JavaScript</option>
                    <option value="python">Python</option>
                  </select>
                </label>
                <label className="block">
                  <span className="ledger-label">Job type</span>
                  <select
                    data-testid="eval-own-category-select"
                    value={ownCategory}
                    onChange={(e) => setOwnCategory(e.target.value)}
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
                <span className="ledger-label">What should the model do?</span>
                <textarea
                  rows={3}
                  data-testid="eval-own-prompt-input"
                  value={ownPrompt}
                  onChange={(e) => setOwnPrompt(e.target.value)}
                  placeholder="Describe the change and any rule the code must keep."
                  className="ledger-input"
                />
              </label>

              {panel === 'upload' ? (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <label className="flex cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-line-strong bg-card px-3 py-4 text-center hover:border-plot">
                    <Upload className="size-4 text-plot" aria-hidden="true" />
                    <span className="text-small font-medium text-ink">Upload starter files</span>
                    <span className="text-caption text-muted">Choose one or more code files</span>
                    <input
                      type="file"
                      multiple
                      data-testid="eval-own-upload-starter"
                      onChange={(e) => void handleOwnUpload('starter', e)}
                      className="sr-only"
                    />
                  </label>
                  <label className="flex cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-line-strong bg-card px-3 py-4 text-center hover:border-plot">
                    <Upload className="size-4 text-plot" aria-hidden="true" />
                    <span className="text-small font-medium text-ink">Upload test files</span>
                    <span className="text-caption text-muted">Node or Python test files</span>
                    <input
                      type="file"
                      multiple
                      data-testid="eval-own-upload-tests"
                      onChange={(e) => void handleOwnUpload('test', e)}
                      className="sr-only"
                    />
                  </label>
                </div>
              ) : (
                <div className="space-y-2 rounded-lg border border-line bg-card p-3">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-[150px_1fr]">
                    <label className="block">
                      <span className="ledger-label">File type</span>
                      <select
                        data-testid="eval-own-paste-kind"
                        value={pasteKind}
                        onChange={(e) => setPasteKind(e.target.value as 'starter' | 'test')}
                        className="ledger-input"
                      >
                        <option value="starter">Starter file</option>
                        <option value="test">Test file</option>
                      </select>
                    </label>
                    <label className="block">
                      <span className="ledger-label">File path</span>
                      <input
                        type="text"
                        data-testid="eval-own-paste-path"
                        value={pastePath}
                        onChange={(e) => setPastePath(e.target.value)}
                        placeholder={pasteKind === 'starter' ? 'src/index.ts' : 'tests/index.test.ts'}
                        className="ledger-input font-code text-caption"
                      />
                    </label>
                  </div>
                  <label className="block">
                    <span className="ledger-label">File content</span>
                    <textarea
                      rows={5}
                      data-testid="eval-own-paste-content"
                      value={pasteContent}
                      onChange={(e) => setPasteContent(e.target.value)}
                      placeholder={pasteKind === 'starter' ? 'Paste your code here' : 'Paste your Node or Python test here'}
                      className="ledger-input font-code text-caption"
                    />
                  </label>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      data-testid="btn-own-paste-add"
                      disabled={!pastePath.trim()}
                      onClick={handleOwnPasteAdd}
                      className="ledger-btn-secondary ledger-btn-sm"
                    >
                      Add file
                    </button>
                  </div>
                </div>
              )}

              {totalOwnFiles > 0 ? (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <AddedFileList
                    title="Starter files"
                    testId="eval-own-starter-list"
                    files={ownStarterFiles}
                    onRemove={(path) => setOwnStarterFiles((prev) => prev.filter((f) => f.path !== path))}
                  />
                  <AddedFileList
                    title="Test files"
                    testId="eval-own-test-list"
                    files={ownTestFiles}
                    emptyText="None yet. Add a test file to score answers."
                    onRemove={(path) => setOwnTestFiles((prev) => prev.filter((f) => f.path !== path))}
                  />
                </div>
              ) : null}

              <p className="text-caption text-muted">
                Up to {MAX_TASK_FILES} files per task, 250,000 bytes each, 2 MB total. Tests run in Node or Python.
                {totalOwnFiles > 0 ? ` ${pluralize(totalOwnFiles, 'file')} added (${formatFileBytes(totalOwnBytes)}).` : ''}
              </p>

              {ownError ? (
                <p role="alert" data-testid="eval-own-files-error" className="text-small text-bad">
                  {ownError}
                </p>
              ) : null}

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    resetOwnForm();
                    setPanel(null);
                  }}
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  data-testid="btn-own-add-task"
                  disabled={!ownTitle.trim() || !ownPrompt.trim() || ownStarterFiles.length === 0}
                  onClick={submitOwnTask}
                  className="ledger-btn-primary ledger-btn-sm"
                >
                  Add task
                </button>
              </div>
            </div>
          ) : null}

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
              focusTaskId={focusTaskId}
              taskEstimates={taskEstimates}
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
              No tasks yet. Describe one, upload files, or add your own.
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

function AddedFileList({
  title,
  testId,
  files,
  emptyText = 'None yet.',
  onRemove,
}: {
  title: string;
  testId: string;
  files: readonly EvalWorkspaceFile[];
  emptyText?: string;
  onRemove: (path: string) => void;
}) {
  return (
    <div data-testid={testId} className="rounded-lg border border-line bg-card p-2.5">
      <p className="text-caption font-semibold text-mid">
        {title} ({files.length})
      </p>
      {files.length === 0 ? (
        <p className="mt-1 text-caption text-muted">{emptyText}</p>
      ) : (
        <ul className="mt-1.5 space-y-1">
          {files.map((f) => (
            <li key={f.path} className="flex items-center justify-between gap-2 text-caption text-ink">
              <span className="truncate font-code">{f.path}</span>
              <span className="flex shrink-0 items-center gap-1.5 text-muted">
                {formatFileBytes(utf8ByteLength(f.content))}
                <button
                  type="button"
                  aria-label={`Remove ${f.path}`}
                  onClick={() => onRemove(f.path)}
                  className="rounded p-0.5 text-muted hover:bg-bad-soft hover:text-bad"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
