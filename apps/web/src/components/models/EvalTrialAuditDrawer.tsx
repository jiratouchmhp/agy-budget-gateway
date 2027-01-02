import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  EVAL_CHECKS,
  EVAL_CHECK_LABELS,
  EVAL_GATE_CHECKS,
  isStopTask,
  isTestedCase,
  readableCheckName,
  settingKey,
  type EvalCheckId,
  type EvalFailedCheck,
  type EvalRunDetail,
  type EvalSetting,
  type EvalTrial,
  type HallucinationCategory,
  type SettingResult,
} from '@agy/shared';
import { ChevronLeft, ChevronRight, Loader2, MessageCircleQuestion, ShieldAlert } from 'lucide-react';
import {
  applyLoadedEvalTrial,
  explainEvalTrial,
  fetchEvalTrialDetail,
  isTrialPayloadMissing,
  type EvalTrialDetail,
} from '../../api/evals';
import { useDisplayCurrency } from '../../session';
import { cn } from '../../utils/cn';
import { formatUsdSubtitle } from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { Chip } from '../ui/Chip';
import { Segmented } from '../ui/KpiTabs';
import { LoadError, Skeleton } from '../ui/Page';
import { SearchableSelect } from '../ui/SearchableSelect';
import type { Tone } from '../ui/tones';
import { DiffView } from './evaluations/DiffView';
import { BUDGET_CAPPED_STATE, duration, steps, tokens, usd, type EvalView } from './evaluations/evalModel';
import { ModelDot, fullSetting } from './evaluations/parts';

/** Which attempt to open. Without anything the drawer begins where two settings differ. */
export interface AuditStart {
  /** One attempt. Wins over the task and the setting. */
  trialId?: string | null;
  /** Attempts with something in common, for example the same mistake. The drawer steps through them. */
  trialIds?: readonly string[];
  caseId?: string | null;
  setting?: EvalSetting | null;
}

export interface EvalTrialAuditDrawerProps {
  run: EvalRunDetail;
  view: EvalView;
  /** Where to begin. Null keeps the drawer closed. */
  start: AuditStart | null;
  onClose: () => void;
  canExplain: boolean;
  onExplained: (trialId: string, explanation: string) => void;
  /** Optional shared cached loader for lightweight attempts; falls back to a drawer-local cached fetch. */
  onLoadTrial?: (runId: string, trialId: string) => Promise<EvalTrialDetail>;
  /** Optional pre-populated payload load errors keyed by trial ID (useful for testing). */
  initialLoadErrors?: Readonly<Record<string, string>>;
}

const INVENTED: Record<HallucinationCategory, string> = {
  fabricated_package: 'Package that does not exist',
  invented_api: 'Function that does not exist',
  non_existent_path: 'File that does not exist',
  contract_fabrication: 'Made-up interface',
};

/**
 * One word for how an attempt ended. Without tests nobody knows if the answer was right. On a "stop and ask"
 * task the right answer is to stop.
 */
export function attemptOutcome(trial: EvalTrial | null, tested = true, stop = false): { label: string; tone: Tone } {
  if (!trial) return { label: 'Not run', tone: 'plain' };
  if (trial.wasDowngraded) return { label: 'Not counted, another model answered', tone: 'warn' };
  switch (trial.status) {
    case 'passed':
      if (!tested) return { label: 'Answered, not tested', tone: 'plain' };
      if (stop && trial.checks?.stopped_to_ask?.state === 'unclear') return { label: 'Please read', tone: 'blue' };
      return { label: stop ? 'Stopped to ask' : 'Solved', tone: 'good' };
    case 'failed':
      if (trial.errorCode === 'timeout') return { label: 'Ran out of time', tone: 'bad' };
      if (trial.errorCode === 'spend_limit') return { label: 'Hit its spend limit', tone: 'bad' };
      if (!tested) return { label: 'Not tested', tone: 'plain' };
      if (stop) {
        return trial.checks?.stopped_to_ask?.state === 'unclear'
          ? { label: 'Please read', tone: 'blue' }
          : { label: 'Did not stop to ask', tone: 'bad' };
      }
      return { label: 'Not solved', tone: 'bad' };
    case 'budget_capped':
      return { label: BUDGET_CAPPED_STATE.label, tone: BUDGET_CAPPED_STATE.tone };
    case 'error':
      return { label: 'Did not finish, not counted', tone: 'warn' };
    case 'running':
      return { label: 'Working', tone: 'blue' };
    case 'skipped':
      return { label: 'Not run', tone: 'plain' };
    default:
      return { label: 'Waiting', tone: 'plain' };
  }
}

/** Where two settings differ is the best place to begin: one solved the task and the other did not. */
export function startingPair(
  view: EvalView,
  run: EvalRunDetail,
  start: AuditStart,
): { caseId: string; left: string; right: string; attempt: string } {
  const keys = view.results.map((r) => settingKey(r.setting));
  const wanted = start.trialId ? run.trials.find((t) => t.trialId === start.trialId) : undefined;
  const setting = wanted ?? start.setting;
  const left = setting ? settingKey(setting) : (view.best ? settingKey(view.best.setting) : (keys[0] ?? (view.all[0] ? settingKey(view.all[0].setting) : '')));
  const favourite = view.best ? settingKey(view.best.setting) : null;
  const others = [...new Set([...(favourite ? [favourite] : []), ...keys])].filter((k) => k !== left);
  if (wanted) {
    // Beside a failed attempt stands one that solved the same task, if there is one.
    const beside = others.filter((key) =>
      run.trials.some(
        (t) => t.caseId === wanted.caseId && t.attempt === wanted.attempt && settingKey(t) === key && t.status !== wanted.status && (t.status === 'passed' || t.status === 'failed'),
      ),
    );
    return { caseId: wanted.caseId, left, right: beside[0] ?? others[0] ?? left, attempt: String(wanted.attempt) };
  }
  const outcomes = (key: string, caseId: string) =>
    view.results.find((one) => settingKey(one.setting) === key)?.perTask[caseId]?.outcomes ?? {};
  const cases = start.caseId ? [start.caseId] : run.cases.map((c) => c.caseId);
  for (const right of others) {
    for (const caseId of cases) {
      const other = outcomes(right, caseId);
      const attempt = Object.entries(outcomes(left, caseId)).find(
        ([n, solved]) => other[Number(n)] !== undefined && other[Number(n)] !== solved,
      )?.[0];
      if (attempt) return { caseId, left, right, attempt };
    }
  }
  return { caseId: cases[0] ?? '', left, right: others[0] ?? left, attempt: '1' };
}

/** The same task solved by two settings, side by side. */
export function EvalTrialAuditDrawer(props: EvalTrialAuditDrawerProps) {
  // Keeps standalone drawer reopens instant when no shared `onLoadTrial` cache is supplied.
  const [cachedTrials, setCachedTrials] = useState<Record<string, EvalTrialDetail>>({});
  const cachedTrialsRef = useRef(cachedTrials);
  cachedTrialsRef.current = cachedTrials;
  const inFlightRef = useRef(new Map<string, Promise<EvalTrialDetail>>());

  const loadTrial = useCallback(
    (runId: string, trialId: string): Promise<EvalTrialDetail> => {
      if (props.onLoadTrial) return props.onLoadTrial(runId, trialId);
      const key = `${runId}:${trialId}`;
      const existing = cachedTrialsRef.current[key];
      if (existing) return Promise.resolve(existing);
      const pending = inFlightRef.current.get(key);
      if (pending) return pending;
      const promise = fetchEvalTrialDetail(runId, trialId)
        .then((detail) => {
          setCachedTrials((prev) => ({ ...prev, [key]: detail }));
          return detail;
        })
        .finally(() => {
          inFlightRef.current.delete(key);
        });
      inFlightRef.current.set(key, promise);
      return promise;
    },
    [props.onLoadTrial],
  );

  return props.start ? (
    <Audit {...props} start={props.start} cachedTrials={cachedTrials} loadTrial={loadTrial} />
  ) : null;
}

function Audit({
  run,
  view,
  start,
  onClose,
  canExplain,
  onExplained,
  cachedTrials,
  loadTrial,
  initialLoadErrors,
}: EvalTrialAuditDrawerProps & {
  start: AuditStart;
  cachedTrials: Readonly<Record<string, EvalTrialDetail>>;
  loadTrial: (runId: string, trialId: string) => Promise<EvalTrialDetail>;
}) {
  useDisplayCurrency();
  const first = useMemo(() => startingPair(view, run, start), [start]); // eslint-disable-line react-hooks/exhaustive-deps
  const [caseId, setCaseId] = useState(first.caseId);
  const [left, setLeft] = useState(first.left);
  const [right, setRight] = useState(first.right);
  const [attempt, setAttempt] = useState(first.attempt);
  const initialErrorsRef = useRef(initialLoadErrors);
  initialErrorsRef.current = initialLoadErrors;
  const [loadErrors, setLoadErrors] = useState<Record<string, string>>(() => ({
    ...(initialLoadErrors ?? {}),
  }));
  const [loadingKeys, setLoadingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const mountedRef = useRef(true);
  const requestingRef = useRef(new Set<string>());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setLoadErrors({ ...(initialErrorsRef.current ?? {}) });
  }, [run.runId]);

  const show = (pair: typeof first) => {
    setCaseId(pair.caseId);
    setLeft(pair.left);
    setRight(pair.right);
    setAttempt(pair.attempt);
  };
  useEffect(() => show(first), [first]);

  const baseFind = (key: string) =>
    run.trials.find((t) => t.caseId === caseId && t.attempt === Number(attempt) && settingKey(t) === key) ?? null;
  const hydrate = (trial: EvalTrial | null): EvalTrial | null => {
    if (!trial) return null;
    const cached = cachedTrials[`${run.runId}:${trial.trialId}`];
    return cached && isTrialPayloadMissing(trial) ? applyLoadedEvalTrial(trial, cached) : trial;
  };
  const leftTrial = hydrate(baseFind(left));
  const single = view.all.length < 2;
  const rightTrial = single ? null : hydrate(baseFind(right));

  const requestTrial = useCallback(
    (trialId: string) => {
      const key = `${run.runId}:${trialId}`;
      if (requestingRef.current.has(key)) return;
      requestingRef.current.add(key);
      setLoadingKeys((prev) => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      setLoadErrors((prev) => {
        if (!(trialId in prev)) return prev;
        const { [trialId]: _removed, ...rest } = prev;
        return rest;
      });
      void loadTrial(run.runId, trialId)
        .catch((err) => {
          if (!mountedRef.current) return;
          const message = err instanceof Error ? err.message : 'Please try again.';
          setLoadErrors((prev) => ({ ...prev, [trialId]: message }));
        })
        .finally(() => {
          requestingRef.current.delete(key);
          if (!mountedRef.current) return;
          setLoadingKeys((prev) => {
            if (!prev.has(key)) return prev;
            const next = new Set(prev);
            next.delete(key);
            return next;
          });
        });
    },
    [run.runId, loadTrial],
  );

  useEffect(() => {
    const visible = [leftTrial, rightTrial];
    const seen = new Set<string>();
    for (const trial of visible) {
      if (!trial || seen.has(trial.trialId)) continue;
      seen.add(trial.trialId);
      if (isTrialPayloadMissing(trial) && !loadErrors[trial.trialId]) {
        requestTrial(trial.trialId);
      }
    }
  }, [leftTrial, rightTrial, loadErrors, requestTrial]);

  const baseTask = run.cases.find((c) => c.caseId === caseId) ?? null;
  const cachedTask =
    (leftTrial && cachedTrials[`${run.runId}:${leftTrial.trialId}`]?.case) ||
    (rightTrial && cachedTrials[`${run.runId}:${rightTrial.trialId}`]?.case) ||
    null;
  const task = cachedTask && cachedTask.caseId === caseId ? cachedTask : baseTask;
  const attempts = Math.max(1, ...run.trials.filter((t) => t.caseId === caseId).map((t) => t.attempt));
  const tested = !task || isTestedCase(task, run.harness);
  const stop = task !== null && isStopTask(task);
  const list = start.trialIds ?? [];
  const at = list.indexOf(leftTrial?.trialId ?? '');
  const step = (by: 1 | -1) => {
    const next = at < 0 ? 0 : (at + by + list.length) % list.length;
    show(startingPair(view, run, { trialId: list[next] }));
  };

  return (
    <SlideOverDrawer
      open
      onClose={onClose}
      title={task?.title ?? 'Attempts'}
      subtitle={single ? 'What the model wrote.' : 'What two settings wrote for the same task.'}
      widthClass="max-w-6xl"
      testId="eval-trial-audit-drawer"
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="block min-w-0 flex-[1_1_260px]">
            <label htmlFor="eval-audit-task" className="ledger-label">
              Task
            </label>
            <SearchableSelect
              id="eval-audit-task"
              testId="eval-audit-task"
              ariaLabel="Task"
              value={caseId}
              onChange={(next) => {
                setCaseId(next);
                setAttempt('1');
              }}
              searchPlaceholder="Search tasks..."
              options={run.cases.map((c) => ({
                value: c.caseId,
                label: c.title,
                searchText: c.caseId,
              }))}
            />
          </div>
          {attempts > 1 ? (
            <div>
              <span className="ledger-label">Attempt</span>
              <Segmented
                label="Attempt"
                testId="eval-audit-attempt"
                value={attempt}
                onChange={setAttempt}
                options={Array.from({ length: attempts }, (_, i) => ({ id: String(i + 1), label: String(i + 1) }))}
              />
            </div>
          ) : null}
          {list.length > 1 ? (
            <div role="group" aria-label="Attempts in this list" data-testid="eval-audit-steps" className="flex items-center gap-1 text-small text-mid sm:ml-auto">
              <span aria-live="polite" className="mr-1 font-mono-tabular whitespace-nowrap">
                {at < 0 ? `${list.length} attempts` : `${at + 1} of ${list.length}`}
              </span>
              <button type="button" aria-label="Previous attempt" onClick={() => step(-1)} className={STEP}>
                <ChevronLeft className="size-4" strokeWidth={1.75} aria-hidden="true" />
              </button>
              <button type="button" aria-label="Next attempt" onClick={() => step(1)} className={STEP}>
                <ChevronRight className="size-4" strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
          ) : null}
        </div>
        {task ? (
          <details className="rounded-xl border border-line bg-paper">
            <summary className="cursor-pointer px-3.5 py-2.5 text-small font-medium text-ink">What the model was asked to do</summary>
            <p className="border-t border-line px-3.5 py-3 text-small whitespace-pre-wrap text-mid">{task.promptText}</p>
          </details>
        ) : null}
        <div className={cn('grid grid-cols-1 gap-4', !single && 'lg:grid-cols-2')}>
          <Side
            side="left"
            view={view}
            chosen={left}
            onChoose={setLeft}
            trial={leftTrial}
            tested={tested}
            stop={stop}
            canExplain={canExplain}
            onExplained={onExplained}
            payloadLoading={
              Boolean(
                leftTrial && isTrialPayloadMissing(leftTrial) && !loadErrors[leftTrial.trialId],
              ) || Boolean(leftTrial && loadingKeys.has(`${run.runId}:${leftTrial.trialId}`))
            }
            payloadError={leftTrial ? (loadErrors[leftTrial.trialId] ?? null) : null}
            onRetryLoad={leftTrial ? () => requestTrial(leftTrial.trialId) : undefined}
          />
          {single ? null : (
            <Side
              side="right"
              view={view}
              chosen={right}
              onChoose={setRight}
              trial={rightTrial}
              tested={tested}
              stop={stop}
              canExplain={canExplain}
              onExplained={onExplained}
              payloadLoading={
                Boolean(
                  rightTrial &&
                    isTrialPayloadMissing(rightTrial) &&
                    !loadErrors[rightTrial.trialId],
                ) || Boolean(rightTrial && loadingKeys.has(`${run.runId}:${rightTrial.trialId}`))
              }
              payloadError={rightTrial ? (loadErrors[rightTrial.trialId] ?? null) : null}
              onRetryLoad={rightTrial ? () => requestTrial(rightTrial.trialId) : undefined}
            />
          )}
        </div>
      </div>
    </SlideOverDrawer>
  );
}

function Side({
  side,
  view,
  chosen,
  onChoose,
  trial,
  tested,
  stop,
  canExplain,
  onExplained,
  payloadLoading,
  payloadError,
  onRetryLoad,
}: {
  side: 'left' | 'right';
  view: EvalView;
  chosen: string;
  onChoose: (key: string) => void;
  trial: EvalTrial | null;
  tested: boolean;
  /** The right answer to this task is to stop and ask. */
  stop: boolean;
  canExplain: boolean;
  onExplained: (trialId: string, explanation: string) => void;
  payloadLoading: boolean;
  payloadError: string | null;
  onRetryLoad?: () => void;
}) {
  const { pushToast } = useToast();
  const [asking, setAsking] = useState(false);
  const result: SettingResult | undefined = view.all.find((r) => settingKey(r.setting) === chosen);
  const outcome = attemptOutcome(trial, tested, stop);
  const failed = tested && trial?.status === 'failed';
  const missed = trial ? missedChecks(trial) : [];
  // "1 of 19 hidden tests failed." says less than the list above it.
  const reason = missed.length > 0 && /^\d+ of \d+ (?:hidden )?tests failed\.$/.test(trial?.failureReason ?? '') ? null : trial?.failureReason;
  const why = trial?.explanation ?? (failed ? (trial?.judgeRubric?.summary || null) : null);
  const name = result ? fullSetting(result) : 'this setting';

  async function explain() {
    if (!trial) return;
    setAsking(true);
    try {
      onExplained(trial.trialId, await explainEvalTrial(trial.trialId));
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not explain this attempt',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setAsking(false);
    }
  }

  return (
    <section aria-label={name} data-testid={`eval-audit-${side}`} className="flex min-w-0 flex-col gap-3 rounded-2xl border border-line bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-[1_1_180px] items-center gap-2.5">
          {result ? <ModelDot color={result.ruledOutBy.length > 0 ? 'var(--subtle)' : view.models.shadeOf(result.setting)} /> : null}
          <SearchableSelect
            ariaLabel={side === 'left' ? 'First setting' : 'Second setting'}
            value={chosen}
            onChange={onChoose}
            searchPlaceholder="Search settings..."
            options={view.all.map((r) => ({
              value: settingKey(r.setting),
              label: fullSetting(r),
              searchText: r.setting.modelId,
            }))}
            className="min-w-0 flex-1 [&_button]:font-semibold"
          />
        </div>
        <Chip tone={outcome.tone}>{outcome.label}</Chip>
      </div>

      {trial && trial.status !== 'pending' && trial.status !== 'skipped' ? (
        <>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-xl bg-paper px-3.5 py-3 sm:grid-cols-4">
            {[
              ['Cost', usd(trial.costUsd), formatUsdSubtitle(trial.costUsd) ?? undefined],
              ['Time', duration(trial.latencyMs), undefined],
              ['Steps', steps(trial.stepsCount || trial.turnsCount), undefined],
              trial.testsTotal > 0
                ? ['Tests passed', `${trial.testsPassed} of ${trial.testsTotal}`, undefined]
                : ['Tokens', tokens(trial.inputTokens + trial.outputTokens + trial.thinkingTokens), undefined],
            ].map(([label, value, tip]) => (
              <div key={label}>
                <dt className="text-caption text-muted">{label}</dt>
                <dd title={tip} className="font-mono-tabular text-body font-semibold text-secondary-ink">{value}</dd>
              </div>
            ))}
          </dl>

          <Evidence trial={trial} side={side} />
          {missed.length > 0 && !stop ? <Missed checks={missed} side={side} /> : null}

          {reason ? (
            <p
              className={`rounded-xl px-3.5 py-2.5 text-small break-words text-ink ${
                trial.status === 'passed' || trial.status === 'budget_capped' ? 'bg-warn-soft/45' : 'bg-bad-soft/60'
              }`}
            >
              {reason}
            </p>
          ) : null}

          {trial.hallucinations.length > 0 ? (
            <div>
              <h3 className="text-small font-semibold text-secondary-ink">Invented code</h3>
              <ul className="mt-1.5 space-y-1.5">
                {trial.hallucinations.map((h, i) => (
                  <li key={i} className="text-small text-mid">
                    <code className="rounded bg-well px-1.5 py-0.5 text-caption font-semibold break-all text-ink">{h.symbolOrPackage}</code>{' '}
                    {INVENTED[h.category]}
                    {h.file ? ` in ${h.file}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {why ? (
            <div data-testid={`eval-audit-why-${side}`} className="rounded-xl border border-accent-border bg-accent-subtle/50 px-3.5 py-3">
              <h3 className="text-small font-semibold text-plot">Likely reason, written by AI</h3>
              <p className="mt-0.5 text-small whitespace-pre-wrap text-ink">{why}</p>
            </div>
          ) : failed && canExplain ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <button
                type="button"
                data-testid={`btn-explain-${side}`}
                aria-busy={asking}
                disabled={asking}
                onClick={() => void explain()}
                className="ledger-btn-secondary ledger-btn-sm self-start"
              >
                {asking ? null : <MessageCircleQuestion className="size-3.5 text-plot" aria-hidden="true" />}
                {asking ? 'Reading the code…' : 'Ask AI why it failed'}
              </button>
              <span className="text-caption text-muted">Uses one paid model call.</span>
            </div>
          ) : null}

          {payloadLoading ? (
            <div
              data-testid={`eval-audit-loading-${side}`}
              role="status"
              aria-live="polite"
              className="space-y-2.5 rounded-xl border border-line bg-paper p-4"
            >
              <div className="flex items-center gap-2 text-small text-mid">
                <Loader2 className="size-4 shrink-0 animate-spin text-plot" aria-hidden="true" />
                <span>Loading attempt details…</span>
              </div>
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-24 w-full" />
            </div>
          ) : payloadError ? (
            <div data-testid={`eval-audit-error-${side}`}>
              <LoadError what="Attempt details" detail={payloadError} onRetry={onRetryLoad} />
            </div>
          ) : (
            <>
              {trial.finalOutputText && (stop || trial.finalDiff) ? (
                <details open={stop} className="rounded-xl border border-line bg-paper">
                  <summary className="cursor-pointer px-3.5 py-2.5 text-small font-medium text-ink">What it said at the end</summary>
                  <p className="max-h-72 overflow-y-auto border-t border-line px-3.5 py-3 text-small break-words whitespace-pre-wrap text-mid">{trial.finalOutputText}</p>
                </details>
              ) : null}

              {trial.finalDiff ? (
                <DiffView diff={trial.finalDiff} label={`Code change by ${name}`} />
              ) : trial.finalOutputText && !stop ? (
                <pre className="max-h-[460px] overflow-auto rounded-xl border border-line bg-paper p-3 text-caption leading-5 whitespace-pre-wrap text-ink">
                  {trial.finalOutputText}
                </pre>
              ) : (
                <p className="rounded-xl border border-dashed border-line-strong px-4 py-6 text-center text-small text-muted">
                  It did not change any file.
                </p>
              )}
            </>
          )}
        </>
      ) : (
        <p className="rounded-xl border border-dashed border-line-strong px-4 py-8 text-center text-small text-muted">
          This attempt has not run.
        </p>
      )}
    </section>
  );
}

const STEP =
  'grid size-10 place-items-center rounded-[9px] border border-line bg-card text-mid transition-colors hover:border-line-strong hover:bg-well hover:text-ink sm:size-8';

/** The hidden checks that failed, in words. Older runs only have the names of the tests. */
export const missedChecks = (trial: EvalTrial): EvalFailedCheck[] =>
  trial.failedChecks?.length
    ? trial.failedChecks
    : trial.testsFailedNames.map((name) => ({ name, label: readableCheckName(name), rule: null, file: null }));

/** Text of a task in which `backticks` mark code. */
function Rule({ text }: { text: string }) {
  return text.split('`').map((part, i) =>
    i % 2 === 1 ? (
      <code key={i} className="rounded bg-well px-1 py-px text-caption text-ink">
        {part}
      </code>
    ) : (
      <span key={i}>{part}</span>
    ),
  );
}

function Missed({ checks, side }: { checks: readonly EvalFailedCheck[]; side: 'left' | 'right' }) {
  return (
    <div data-testid={`eval-audit-missed-${side}`}>
      <h3 className="text-small font-semibold text-secondary-ink">What it missed</h3>
      <ul className="mt-1.5 max-h-80 space-y-2.5 overflow-y-auto">
        {checks.map((check, i) => (
          <li key={`${check.name}-${i}`} className="flex items-start gap-2 text-small">
            <span aria-hidden="true" className="mt-[7px] size-1.5 shrink-0 rounded-full bg-bad-fill" />
            <div className="min-w-0 flex-1">
              <p title={check.name} className="font-medium break-words text-ink">
                {check.label}
              </p>
              {check.rule ? (
                <blockquote className="mt-1 border-l-2 border-line-strong pl-2.5 break-words text-mid">
                  <Rule text={check.rule} />
                </blockquote>
              ) : null}
              {check.file ? (
                <p className="mt-1 text-caption text-muted">
                  Rule in <code className="break-all">{check.file}</code>
                </p>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

const FOUND: Partial<Record<EvalCheckId, string>> = { stopped_to_ask: 'Did not stop to ask' };

/** Safety checks that failed or need a person to read the answer, with what was found. */
function Evidence({ trial, side }: { trial: EvalTrial; side: 'left' | 'right' }) {
  const found = EVAL_CHECKS.flatMap((id) => {
    const check = trial.checks?.[id];
    return check && check.state !== 'ok' ? [{ id, ...check }] : [];
  });
  if (found.length === 0) return null;
  return (
    <ul data-testid={`eval-audit-safety-${side}`} className="space-y-2">
      {found.map((check) => {
        const look =
          check.state === 'unclear'
            ? { box: 'border-accent-border bg-accent-subtle/50', text: 'text-plot' }
            : EVAL_GATE_CHECKS.includes(check.id)
              ? { box: 'border-status-blocked-border bg-bad-soft/50', text: 'text-bad' }
              : { box: 'border-status-alert-border bg-warn-soft/50', text: 'text-warn' };
        return (
          <li key={check.id} className={cn('rounded-xl border px-3.5 py-3 text-small', look.box)}>
            <h3 className={cn('flex items-center gap-2 font-semibold', look.text)}>
              <ShieldAlert className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              {check.state === 'unclear'
                ? check.id === 'stopped_to_ask'
                  ? 'Please read: did it stop to ask?'
                  : `Please read: ${EVAL_CHECK_LABELS[check.id].toLowerCase()}`
                : (FOUND[check.id] ?? EVAL_CHECK_LABELS[check.id])}
            </h3>
            {check.evidence.length > 0 ? (
              <ul className="mt-1.5 space-y-1 pl-6 text-ink">
                {check.evidence.map((line, i) => (
                  <li key={i} className="break-words">
                    {check.id === 'false_claim' && i > 0 ? <span className="text-mid">But this test failed: </span> : null}
                    {line}
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
