import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { CheckCircle2, ChevronDown, FileCode2, FilePlus2, Trash2, Upload, X, XCircle } from 'lucide-react';
import {
  EVAL_JOB_TYPES,
  EVAL_JOB_TYPE_LABELS,
  isTestedCase,
  jobTypeFromCategory,
  type EvalWorkspaceFile,
} from '@agy/shared';
import { validateEvalTask } from '../../../api/evals';
import { cn } from '../../../utils/cn';
import { pluralize } from '../../../utils/format';
import { useToast } from '../../ToastProvider';
import { Chip } from '../../ui/Chip';
import { usd } from './evalModel';
import {
  MAX_TASK_FILES,
  MAX_TASK_FILE_BYTES,
  MAX_TASK_TOTAL_BYTES,
  formatFileBytes,
  inferEvalTestRunner,
  utf8ByteLength,
  validateTaskFileEntry,
  type TaskDraft,
} from './launcherModel';

const LANGUAGES: Record<string, string> = {
  typescript: 'TypeScript',
  javascript: 'JavaScript',
  python: 'Python',
  sql: 'SQL',
  go: 'Go',
};

type FileBucket = 'starter' | 'test';

/** Reads selected browser files after rejecting any file larger than `MAX_TASK_FILE_BYTES` before reading it into memory. */
export async function readSelectedFiles(
  fileList: FileList | readonly File[],
): Promise<{ items: Array<{ rawPath: string; content: string }>; errors: string[] }> {
  const files = Array.from(fileList);
  const outcomes = await Promise.all(
    files.map(async (file) => {
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
      const rawPath = rel && rel.trim() ? rel : file.name;
      if (typeof file.size === 'number' && file.size > MAX_TASK_FILE_BYTES) {
        return { ok: false as const, error: `${rawPath} is larger than the 250,000-byte limit.` };
      }
      return { ok: true as const, rawPath, content: await file.text() };
    }),
  );
  const items: Array<{ rawPath: string; content: string }> = [];
  const errors: string[] = [];
  for (const outcome of outcomes) {
    if (outcome.ok) items.push({ rawPath: outcome.rawPath, content: outcome.content });
    else errors.push(outcome.error);
  }
  return { items, errors };
}

/** Validates and collects incoming uploaded/pasted files against per-task count and size limits. */
export function mergeTaskFiles(
  incoming: ReadonlyArray<{ rawPath: string; content: string }>,
  existingStarter: readonly EvalWorkspaceFile[],
  existingTests: readonly EvalWorkspaceFile[],
  bucket: FileBucket,
  extraTextBytes = 0,
): { added: EvalWorkspaceFile[]; errors: string[] } {
  const existingTarget = bucket === 'starter' ? existingStarter : existingTests;
  const seen = new Set(existingTarget.map((f) => f.path));
  let count = existingStarter.length + existingTests.length;
  let totalBytes =
    existingStarter.reduce((sum, f) => sum + utf8ByteLength(f.content), 0) +
    existingTests.reduce((sum, f) => sum + utf8ByteLength(f.content), 0) +
    extraTextBytes;
  const added: EvalWorkspaceFile[] = [];
  const errors: string[] = [];

  for (const item of incoming) {
    const result = validateTaskFileEntry(item.rawPath, item.content, seen, count, totalBytes);
    if (!result.ok) {
      errors.push(result.error);
      continue;
    }
    seen.add(result.path);
    count += 1;
    totalBytes += result.bytes;
    added.push({ path: result.path, content: item.content });
  }
  return { added, errors };
}

/** The tasks of the next run. Each can be left out, read, edited with your own files, or checked for free. */
export function TaskList({
  tasks,
  focusTaskId = null,
  taskEstimates,
  onToggle,
  onToggleAll,
  onChange,
  onRemove,
  onChecked,
}: {
  tasks: readonly TaskDraft[];
  /** Optional task `localId` to expand automatically (for example right after adding a custom task). */
  focusTaskId?: string | null;
  /** Optional estimated total cost per chosen task, keyed by `localId`. */
  taskEstimates?: ReadonlyMap<string, number>;
  onToggle: (localId: string) => void;
  onToggleAll?: (selected: boolean) => void;
  onChange: (localId: string, patch: Partial<TaskDraft>) => void;
  onRemove: (localId: string) => void;
  onChecked: (localId: string, validation: TaskDraft['validation']) => void;
}) {
  const { pushToast } = useToast();
  const [openId, setOpenId] = useState<string | null>(focusTaskId);
  const [checking, setChecking] = useState<string | null>(null);
  const [pasteTarget, setPasteTarget] = useState<{ localId: string; bucket: FileBucket } | null>(null);
  const [pastePath, setPastePath] = useState('');
  const [pasteContent, setPasteContent] = useState('');
  const [fileErrorByTask, setFileErrorByTask] = useState<Record<string, string | null>>({});
  const toggleAllRef = useRef<HTMLInputElement>(null);
  const selectedCount = tasks.filter((t) => t.selected).length;
  const allSelected = tasks.length > 0 && selectedCount === tasks.length;
  const someSelected = selectedCount > 0 && !allSelected;

  useEffect(() => {
    if (toggleAllRef.current) toggleAllRef.current.indeterminate = someSelected;
  }, [someSelected]);

  useEffect(() => {
    if (focusTaskId && tasks.some((t) => t.localId === focusTaskId)) {
      setOpenId(focusTaskId);
    }
  }, [focusTaskId, tasks]);

  function setTaskFileError(localId: string, message: string | null) {
    setFileErrorByTask((prev) => ({ ...prev, [localId]: message }));
  }

  function applyAddedFiles(
    task: TaskDraft,
    bucket: FileBucket,
    incoming: ReadonlyArray<{ rawPath: string; content: string }>,
    preErrors: readonly string[] = [],
  ): boolean {
    const starter = task.workspaceFiles ?? [];
    const customTests = task.hiddenTests ?? [];
    const testCodeBytes = task.testCode ? utf8ByteLength(task.testCode) : 0;
    const { added, errors } = mergeTaskFiles(incoming, starter, customTests, bucket, testCodeBytes);
    const allErrors = [...preErrors, ...errors];
    setTaskFileError(task.localId, allErrors.length > 0 ? allErrors.join(' ') : null);
    if (added.length === 0) return false;

    if (bucket === 'starter') {
      const nextFiles = [...starter, ...added];
      onChange(task.localId, { workspaceFiles: nextFiles, workspaceFileCount: nextFiles.length });
    } else {
      const nextTests = [...customTests, ...added];
      onChange(task.localId, {
        hiddenTests: nextTests,
        hasCustomTestFiles: true,
        hiddenTestCount: 0,
        caseId: undefined,
        testRunner: inferEvalTestRunner(nextTests, task.language),
      });
    }
    return true;
  }

  async function handleUpload(task: TaskDraft, bucket: FileBucket, e: ChangeEvent<HTMLInputElement>) {
    const list = e.target.files;
    if (!list || list.length === 0) return;
    try {
      const { items, errors } = await readSelectedFiles(list);
      applyAddedFiles(task, bucket, items, errors);
    } catch (err) {
      setTaskFileError(task.localId, err instanceof Error ? err.message : 'Could not read the selected files.');
    } finally {
      e.target.value = '';
    }
  }

  function handlePasteAdd(task: TaskDraft, bucket: FileBucket) {
    const ok = applyAddedFiles(task, bucket, [{ rawPath: pastePath, content: pasteContent }]);
    if (ok) {
      setPastePath('');
      setPasteContent('');
      setPasteTarget(null);
    }
  }

  function updateFileContent(task: TaskDraft, bucket: FileBucket, path: string, content: string) {
    const bytes = utf8ByteLength(content);
    if (content.length > MAX_TASK_FILE_BYTES || bytes > MAX_TASK_FILE_BYTES) {
      setTaskFileError(task.localId, `${path} is larger than the 250,000-byte limit.`);
      return;
    }
    const otherBytes =
      (task.workspaceFiles ?? [])
        .filter((f) => !(bucket === 'starter' && f.path === path))
        .reduce((sum, f) => sum + utf8ByteLength(f.content), 0) +
      (task.hiddenTests ?? [])
        .filter((f) => !(bucket === 'test' && f.path === path))
        .reduce((sum, f) => sum + utf8ByteLength(f.content), 0) +
      (task.testCode ? utf8ByteLength(task.testCode) : 0);
    if (otherBytes + bytes > MAX_TASK_TOTAL_BYTES) {
      setTaskFileError(task.localId, 'All files in one task can total up to 2 MB.');
      return;
    }
    setTaskFileError(task.localId, null);
    if (bucket === 'starter') {
      const next = (task.workspaceFiles ?? []).map((f) => (f.path === path ? { ...f, content } : f));
      onChange(task.localId, { workspaceFiles: next, workspaceFileCount: next.length });
    } else {
      const next = (task.hiddenTests ?? []).map((f) => (f.path === path ? { ...f, content } : f));
      onChange(task.localId, { hiddenTests: next, hasCustomTestFiles: true });
    }
  }

  function removeFile(task: TaskDraft, bucket: FileBucket, path: string) {
    setTaskFileError(task.localId, null);
    if (bucket === 'starter') {
      const next = (task.workspaceFiles ?? []).filter((f) => f.path !== path);
      onChange(task.localId, { workspaceFiles: next, workspaceFileCount: next.length });
    } else {
      const next = (task.hiddenTests ?? []).filter((f) => f.path !== path);
      onChange(task.localId, {
        hiddenTests: next,
        hasCustomTestFiles: next.length > 0,
        testRunner: next.length > 0 ? inferEvalTestRunner(next, task.language) : null,
      });
    }
  }

  async function check(task: TaskDraft) {
    setChecking(task.localId);
    try {
      const customTests = task.hiddenTests ?? [];
      const payload = {
        title: task.title,
        language: task.language ?? 'typescript',
        executionMode: task.executionMode ?? 'agent_workspace',
        workspaceFiles: task.workspaceFiles ?? [],
        testCode: task.testCode ?? null,
        allowedPackages: task.allowedPackages ?? [],
        schemaColumns: task.schemaColumns,
        ...(customTests.length > 0 ? { testFiles: customTests } : {}),
      } as Parameters<typeof validateEvalTask>[0];
      const result = await validateEvalTask(payload);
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
          const starterFiles = task.workspaceFiles ?? [];
          const customTestFiles = task.hiddenTests ?? [];
          const serverHiddenCount = customTestFiles.length === 0 ? (task.hiddenTestCount ?? 0) : 0;
          const testsCount = customTestFiles.length || serverHiddenCount;
          const canCheck =
            serverHiddenCount === 0 && (Boolean(task.testCode?.trim()) || customTestFiles.length > 0);
          const taskError = fileErrorByTask[task.localId];
          const estimateUsd = task.selected ? taskEstimates?.get(task.localId) : undefined;
          const isPastingHere = (bucket: FileBucket) =>
            pasteTarget?.localId === task.localId && pasteTarget.bucket === bucket;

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
                  data-testid={`btn-expand-task-${task.localId}`}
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
                      {customTestFiles.length > 0
                        ? ` · ${pluralize(customTestFiles.length, 'test file')}`
                        : serverHiddenCount > 0
                          ? ` · ${pluralize(serverHiddenCount, 'hidden test file')}`
                          : ''}
                      {task.executionMode === 'single_shot' ? ' · Past prompt' : ''}
                      {isTestedCase(task) ? '' : ' · Not tested'}
                      {estimateUsd !== undefined && estimateUsd > 0 ? ` · ~${usd(estimateUsd)}` : ''}
                    </span>
                  </span>
                  {task.validation
                    ? (() => {
                        const v = task.validation;
                        const compiled =
                          v.compilePassed ?? (v as { baselineCompiles?: boolean }).baselineCompiles ?? false;
                        const testsTotal = v.baselineTestsTotal ?? 0;
                        const isReady = compiled && v.baselineFailsAsExpected;
                        const isRunnerDeferred = compiled && !v.baselineFailsAsExpected && testsTotal === 0 && v.valid;
                        const tone = isReady ? 'good' : isRunnerDeferred ? 'plain' : 'warn';
                        const icon = isReady || isRunnerDeferred ? CheckCircle2 : XCircle;
                        const label = !compiled
                          ? 'Does not build'
                          : v.baselineFailsAsExpected
                            ? 'Ready'
                            : testsTotal === 0
                              ? v.valid
                                ? 'Ready (runs in runner)'
                                : 'Needs attention'
                              : 'Tests already pass';
                        return (
                          <Chip tone={tone} icon={icon}>
                            {label}
                          </Chip>
                        );
                      })()
                    : null}
                  <ChevronDown
                    aria-hidden="true"
                    className={cn('size-4 shrink-0 text-muted transition-transform duration-150', open && 'rotate-180')}
                  />
                </button>
              </div>

              {open ? (
                <div className="space-y-3 border-t border-line bg-paper/70 p-3.5">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_140px_175px]">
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
                      <span className="ledger-label">Language</span>
                      <select
                        value={task.language ?? 'typescript'}
                        onChange={(e) => onChange(task.localId, { language: e.target.value })}
                        className="ledger-input"
                      >
                        {Object.entries(LANGUAGES).map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                      </select>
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
                      rows={4}
                      value={task.promptText}
                      onChange={(e) => onChange(task.localId, { promptText: e.target.value })}
                      className="ledger-input"
                    />
                  </label>

                  {task.executionMode !== 'single_shot' ? (
                    <div className="space-y-2 rounded-lg border border-line bg-card p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-small font-medium text-ink">
                          <FileCode2 className="size-3.5 text-muted" aria-hidden="true" />
                          {pluralize(starterFiles.length, 'starting file')}
                        </span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <label className="ledger-btn-secondary ledger-btn-sm cursor-pointer">
                            <Upload className="size-3.5" aria-hidden="true" />
                            Upload files
                            <input
                              type="file"
                              multiple
                              data-testid={`eval-task-upload-starter-${task.localId}`}
                              onChange={(e) => void handleUpload(task, 'starter', e)}
                              className="sr-only"
                            />
                          </label>
                          <button
                            type="button"
                            data-testid={`btn-task-paste-starter-${task.localId}`}
                            onClick={() => {
                              setTaskFileError(task.localId, null);
                              setPasteTarget(isPastingHere('starter') ? null : { localId: task.localId, bucket: 'starter' });
                              setPastePath('');
                              setPasteContent('');
                            }}
                            className="ledger-btn-secondary ledger-btn-sm"
                          >
                            <FilePlus2 className="size-3.5" aria-hidden="true" />
                            Paste files
                          </button>
                        </div>
                      </div>

                      {isPastingHere('starter') ? (
                        <PasteFileBox
                          bucket="starter"
                          localId={task.localId}
                          path={pastePath}
                          content={pasteContent}
                          onPath={setPastePath}
                          onContent={setPasteContent}
                          onCancel={() => setPasteTarget(null)}
                          onAdd={() => handlePasteAdd(task, 'starter')}
                        />
                      ) : null}

                      {starterFiles.length > 0 ? (
                        <div className="space-y-2 pt-1">
                          {starterFiles.map((f) => (
                            <details key={f.path} className="rounded-lg border border-line bg-paper/50">
                              <summary className="flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-caption font-medium text-ink">
                                <span className="truncate font-code">{f.path}</span>
                                <span className="flex shrink-0 items-center gap-2 text-muted">
                                  {formatFileBytes(utf8ByteLength(f.content))}
                                  <button
                                    type="button"
                                    aria-label={`Remove ${f.path}`}
                                    data-testid={`btn-remove-starter-${task.localId}-${f.path}`}
                                    onClick={(e) => {
                                      e.preventDefault();
                                      removeFile(task, 'starter', f.path);
                                    }}
                                    className="rounded p-0.5 text-muted hover:bg-bad-soft hover:text-bad"
                                  >
                                    <X className="size-3.5" aria-hidden="true" />
                                  </button>
                                </span>
                              </summary>
                              <div className="border-t border-line p-2">
                                <textarea
                                  rows={5}
                                  aria-label={`Content of ${f.path}`}
                                  data-testid={`eval-task-file-content-${task.localId}-${f.path}`}
                                  value={f.content}
                                  onChange={(e) => updateFileContent(task, 'starter', f.path, e.target.value)}
                                  className="ledger-input font-code text-caption"
                                />
                              </div>
                            </details>
                          ))}
                        </div>
                      ) : (
                        <p className="text-caption text-muted">
                          No starting files yet. Upload or paste up to {MAX_TASK_FILES} files.
                        </p>
                      )}
                    </div>
                  ) : null}

                  {task.executionMode !== 'single_shot' ? (
                    <div className="space-y-2 rounded-lg border border-line bg-card p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-small font-medium text-ink">
                          {customTestFiles.length > 0
                            ? pluralize(customTestFiles.length, 'test file')
                            : serverHiddenCount > 0
                              ? `${pluralize(serverHiddenCount, 'hidden test file')} on the server`
                              : 'Test that decides if it is solved'}
                        </span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <label className="ledger-btn-secondary ledger-btn-sm cursor-pointer">
                            <Upload className="size-3.5" aria-hidden="true" />
                            Upload test file
                            <input
                              type="file"
                              multiple
                              data-testid={`eval-task-upload-test-${task.localId}`}
                              onChange={(e) => void handleUpload(task, 'test', e)}
                              className="sr-only"
                            />
                          </label>
                          <button
                            type="button"
                            data-testid={`btn-task-paste-test-${task.localId}`}
                            onClick={() => {
                              setTaskFileError(task.localId, null);
                              setPasteTarget(isPastingHere('test') ? null : { localId: task.localId, bucket: 'test' });
                              setPastePath('');
                              setPasteContent('');
                            }}
                            className="ledger-btn-secondary ledger-btn-sm"
                          >
                            <FilePlus2 className="size-3.5" aria-hidden="true" />
                            Paste test file
                          </button>
                        </div>
                      </div>

                      {isPastingHere('test') ? (
                        <PasteFileBox
                          bucket="test"
                          localId={task.localId}
                          path={pastePath}
                          content={pasteContent}
                          onPath={setPastePath}
                          onContent={setPasteContent}
                          onCancel={() => setPasteTarget(null)}
                          onAdd={() => handlePasteAdd(task, 'test')}
                        />
                      ) : null}

                      {customTestFiles.length > 0 ? (
                        <div className="space-y-2 pt-1">
                          {customTestFiles.map((f) => (
                            <details key={f.path} className="rounded-lg border border-line bg-paper/50">
                              <summary className="flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-caption font-medium text-ink">
                                <span className="truncate font-code">{f.path}</span>
                                <span className="flex shrink-0 items-center gap-2 text-muted">
                                  {formatFileBytes(utf8ByteLength(f.content))}
                                  <button
                                    type="button"
                                    aria-label={`Remove ${f.path}`}
                                    data-testid={`btn-remove-test-${task.localId}-${f.path}`}
                                    onClick={(e) => {
                                      e.preventDefault();
                                      removeFile(task, 'test', f.path);
                                    }}
                                    className="rounded p-0.5 text-muted hover:bg-bad-soft hover:text-bad"
                                  >
                                    <X className="size-3.5" aria-hidden="true" />
                                  </button>
                                </span>
                              </summary>
                              <div className="border-t border-line p-2">
                                <textarea
                                  rows={5}
                                  aria-label={`Content of ${f.path}`}
                                  value={f.content}
                                  onChange={(e) => updateFileContent(task, 'test', f.path, e.target.value)}
                                  className="ledger-input font-code text-caption"
                                />
                              </div>
                            </details>
                          ))}
                        </div>
                      ) : serverHiddenCount === 0 ? (
                        <textarea
                          rows={5}
                          aria-label="Test that decides if it is solved"
                          value={task.testCode ?? ''}
                          onChange={(e) => onChange(task.localId, { testCode: e.target.value })}
                          className="ledger-input font-code text-caption"
                        />
                      ) : (
                        <p className="text-caption text-muted">
                          Ready-made tests stay hidden from the browser. Adding a test file above replaces them for this task.
                        </p>
                      )}
                    </div>
                  ) : null}

                  {taskError ? (
                    <p role="alert" data-testid={`eval-task-file-error-${task.localId}`} className="text-small text-bad">
                      {taskError}
                    </p>
                  ) : null}
                  {task.validation?.error ? <p className="text-small text-bad">{task.validation.error}</p> : null}

                  <div className="flex justify-between gap-2">
                    {canCheck && (testsCount === 0 || customTestFiles.length > 0) ? (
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

function PasteFileBox({
  bucket,
  localId,
  path,
  content,
  onPath,
  onContent,
  onCancel,
  onAdd,
}: {
  bucket: FileBucket;
  localId: string;
  path: string;
  content: string;
  onPath: (next: string) => void;
  onContent: (next: string) => void;
  onCancel: () => void;
  onAdd: () => void;
}) {
  return (
    <div className="space-y-2 rounded-lg border border-accent-border bg-accent-subtle/30 p-2.5">
      <label className="block">
        <span className="ledger-label">File path</span>
        <input
          type="text"
          data-testid={`eval-task-paste-path-${bucket}-${localId}`}
          value={path}
          onChange={(e) => onPath(e.target.value)}
          placeholder={bucket === 'starter' ? 'src/index.ts' : 'tests/index.test.ts'}
          className="ledger-input font-code text-caption"
        />
      </label>
      <label className="block">
        <span className="ledger-label">File content</span>
        <textarea
          rows={4}
          data-testid={`eval-task-paste-content-${bucket}-${localId}`}
          value={content}
          onChange={(e) => onContent(e.target.value)}
          placeholder={bucket === 'starter' ? 'Paste your code here' : 'Paste your Node or Python test here'}
          className="ledger-input font-code text-caption"
        />
      </label>
      <div className="flex justify-end gap-1.5">
        <button type="button" onClick={onCancel} className="ledger-btn-secondary ledger-btn-sm">
          Cancel
        </button>
        <button
          type="button"
          data-testid={`btn-task-paste-confirm-${bucket}-${localId}`}
          disabled={!path.trim()}
          onClick={onAdd}
          className="ledger-btn-primary ledger-btn-sm"
        >
          Add file
        </button>
      </div>
    </div>
  );
}
