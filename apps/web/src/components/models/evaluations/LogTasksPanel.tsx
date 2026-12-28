import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { EvalLogCandidate } from '@agy/shared';
import { draftEvalTask, getEvalLogCandidates } from '../../../api/evals';
import { cn } from '../../../utils/cn';
import { formatRelativeTime, pluralize } from '../../../utils/format';
import { useToast } from '../../ToastProvider';
import { Callout } from '../../ui/Callout';
import { Chip } from '../../ui/Chip';
import { Segmented } from '../../ui/KpiTabs';
import { duration, tokens, usd } from './evalModel';
import { toDraft, type TaskDraft } from './launcherModel';

export type LogSource = 'logs_telemetry' | 'logs_soc';

export interface LogTasks {
  tasks: TaskDraft[];
  name: string;
  source: LogSource;
  accessReason: string;
}

const MIN_REASON = 6;

function baselineOf(c: EvalLogCandidate) {
  return {
    requestId: c.requestId,
    modelId: c.servedModel,
    inputTokens: c.inputTokens,
    cachedTokens: c.cachedTokens,
    outputTokens: c.outputTokens,
    thinkingTokens: c.thinkingTokens,
    costUsd: c.costUsd,
    latencyMs: c.latencyMs,
    workflowType: c.workflowType,
    programmingLanguage: c.programmingLanguage,
    toolSequence: c.toolSequence,
  };
}

/** Leaves out the repository, because this text goes to the drafting model as it is. */
export function draftGoal(c: EvalLogCandidate): string {
  return `Create a realistic self-contained ${c.programmingLanguage || 'typescript'} coding task like a ${c.workflowType || 'ide'} session.`;
}

/** Makes tasks from what developers did, either from usage alone or from their redacted prompts. */
export function LogTasksPanel({
  canUsePrompts,
  draftModelId,
  initialSource = 'logs_telemetry',
  initialItems,
  onTasks,
}: {
  canUsePrompts: boolean;
  draftModelId?: string;
  initialSource?: LogSource;
  initialItems?: readonly EvalLogCandidate[];
  onTasks: (made: LogTasks) => void;
}) {
  const { pushToast } = useToast();
  const [source, setSource] = useState<LogSource>(initialSource);
  const [items, setItems] = useState<readonly EvalLogCandidate[]>(initialItems ?? []);
  const [picked, setPicked] = useState<string[]>([]);
  const [language, setLanguage] = useState('');
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [accessReason, setAccessReason] = useState('');
  const [loading, setLoading] = useState(false);
  const [making, setMaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prompts = source === 'logs_soc';
  const needsReason = prompts && accessReason.trim().length < MIN_REASON;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const found = await getEvalLogCandidates(
        { source, language: language || undefined, onlyErrors: errorsOnly, limit: 20 },
        { accessReason: prompts ? accessReason.trim() : undefined },
      );
      setItems(found.candidates);
      setPicked(found.candidates.slice(0, 3).map((c) => c.candidateId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Please try again.');
    } finally {
      setLoading(false);
    }
  }, [source, language, errorsOnly, prompts, accessReason]);

  // Usage loads by itself. Prompts wait for a reason, because every look is recorded.
  useEffect(() => {
    if (source === 'logs_telemetry' && !initialItems) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, language, errorsOnly]);

  async function makeTasks() {
    const chosen = items.filter((c) => picked.includes(c.candidateId));
    if (prompts) {
      onTasks({
        source,
        accessReason: accessReason.trim(),
        name: `Past prompts (${chosen.length})`,
        tasks: chosen.map((c) =>
          toDraft(
            {
              title: c.suggestedTitle,
              category: 'other',
              language: c.programmingLanguage || 'typescript',
              executionMode: 'single_shot',
              promptText: c.redactedPromptJson || c.redactedPromptPreview || c.suggestedTitle,
              workspaceFiles: [],
              testCode: null,
              allowedPackages: [],
              expectedTools: c.toolSequence,
              baseline: baselineOf(c),
            },
            'prompt',
          ),
        ),
      });
      return;
    }
    setMaking(true);
    try {
      const tasks: TaskDraft[] = [];
      for (const c of chosen) {
        const lang = c.programmingLanguage || 'typescript';
        const made = await draftEvalTask({
          mode: 'logs_telemetry',
          goal: draftGoal(c),
          language: lang,
          category: 'other',
          executionMode: 'agent_workspace',
          modelId: draftModelId,
          telemetryProfile: {
            workflowType: c.workflowType,
            programmingLanguage: c.programmingLanguage,
            repoSlug: c.repoSlug,
            toolSequence: c.toolSequence,
            avgInputTokens: c.inputTokens,
            errorHotspots: c.errorCode ? [c.errorCode] : [],
          },
        });
        tasks.push({ ...toDraft({ ...made.case, baseline: baselineOf(c) }, 'usage'), validation: made.validation ?? null });
      }
      onTasks({ source, accessReason: '', name: `Tasks from usage (${tasks.length})`, tasks });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not write the tasks',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setMaking(false);
    }
  }

  return (
    <div data-testid="eval-logs-panel" className="space-y-3 rounded-xl border border-line bg-paper p-4">
      <div className="flex flex-wrap items-center gap-2">
        {canUsePrompts ? (
          <Segmented
            label="What to use"
            value={source}
            onChange={(next) => {
              setSource(next);
              setItems([]);
              setPicked([]);
              setError(null);
            }}
            options={[
              { id: 'logs_telemetry', label: 'Usage only', testId: 'eval-submode-telemetry' },
              { id: 'logs_soc', label: 'Redacted prompts', testId: 'eval-submode-soc' },
            ]}
          />
        ) : null}
        <select
          aria-label="Language"
          value={language}
          onChange={(e) => setLanguage(e.target.value)}
          className="ledger-input !w-auto"
        >
          <option value="">All languages</option>
          <option value="typescript">TypeScript</option>
          <option value="python">Python</option>
          <option value="go">Go</option>
          <option value="sql">SQL</option>
        </select>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-small text-ink">
          <input type="checkbox" checked={errorsOnly} onChange={(e) => setErrorsOnly(e.target.checked)} className="size-4 rounded" />
          Only with errors
        </label>
        <button
          type="button"
          data-testid="btn-refresh-log-candidates"
          disabled={loading || needsReason}
          onClick={() => void load()}
          className="ledger-btn-secondary ledger-btn-sm ml-auto"
        >
          <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} aria-hidden="true" />
          {items.length > 0 ? 'Refresh' : 'Load'}
        </button>
      </div>

      {prompts ? (
        <label className="block">
          <span className="ledger-label">Why you need to see these prompts. This is recorded.</span>
          <input
            type="text"
            data-testid="eval-soc-access-reason"
            value={accessReason}
            onChange={(e) => setAccessReason(e.target.value)}
            placeholder="For example, compare models on last week's bug fixes"
            className="ledger-input"
          />
          <span className="mt-1.5 block text-caption text-mid" data-testid="eval-prompts-untested">
            Past prompts have no tests. You can compare cost and time, not quality.
          </span>
        </label>
      ) : (
        <p className="text-caption text-muted">The model that writes the tasks gets the language, type of work, tools, token counts, error codes and the short
          repository name. Never what a developer wrote.</p>
      )}

      {error ? (
        <Callout tone="warn" title="Could not load recent work">
          {error}
        </Callout>
      ) : null}

      {items.length === 0 ? (
        <p className="rounded-lg border border-dashed border-line-strong bg-card px-4 py-5 text-center text-small text-muted">
          {loading ? 'Loading recent work…' : prompts ? 'Give a reason, then load the prompts.' : 'No recent work matches.'}
        </p>
      ) : (
        <ul className="max-h-64 divide-y divide-line overflow-y-auto rounded-xl border border-line bg-card">
          {items.map((c) => {
            const on = picked.includes(c.candidateId);
            return (
              <li key={c.candidateId}>
                <label
                  data-testid={`eval-log-candidate-${c.candidateId}`}
                  className={cn('flex cursor-pointer items-start gap-3 px-3.5 py-2.5', on && 'bg-accent-subtle/60')}
                >
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={() =>
                      setPicked((prev) => (on ? prev.filter((id) => id !== c.candidateId) : [...prev, c.candidateId]))
                    }
                    className="mt-0.5 size-4 rounded"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-1.5 text-small font-semibold text-ink">
                      {c.suggestedTitle}
                      {c.errorCode ? <Chip tone="hot">Had errors</Chip> : null}
                    </span>
                    <span className="block font-mono-tabular text-caption text-muted">
                      {formatRelativeTime(c.eventTs)} · {tokens(c.inputTokens + c.outputTokens)} tokens · {usd(c.costUsd)} ·{' '}
                      {duration(c.latencyMs)}
                    </span>
                    {c.redactedPromptPreview ? (
                      <span className="mt-0.5 line-clamp-2 text-caption text-mid">{c.redactedPromptPreview}</span>
                    ) : null}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}

      <div className="flex justify-end">
        <button
          type="button"
          data-testid="btn-make-log-tasks"
          aria-busy={making}
          disabled={making || picked.length === 0}
          onClick={() => void makeTasks()}
          className="ledger-btn-primary ledger-btn-sm"
        >
          {making ? 'Writing tasks…' : `Make ${pluralize(picked.length, 'task')}`}
        </button>
      </div>
    </div>
  );
}
