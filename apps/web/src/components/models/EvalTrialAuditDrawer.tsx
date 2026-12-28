import { useEffect, useMemo, useState } from 'react';
import {
  isTestedCase,
  settingKey,
  type EvalRunDetail,
  type EvalSetting,
  type EvalTrial,
  type HallucinationCategory,
  type SettingResult,
} from '@agy/shared';
import { MessageCircleQuestion } from 'lucide-react';
import { explainEvalTrial } from '../../api/evals';
import { cn } from '../../utils/cn';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { Chip } from '../ui/Chip';
import { Segmented } from '../ui/KpiTabs';
import type { Tone } from '../ui/tones';
import { DiffView } from './evaluations/DiffView';
import { duration, steps, tokens, usd, type EvalView } from './evaluations/evalModel';
import { ModelDot, fullSetting } from './evaluations/parts';

export interface AuditStart {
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
}

const INVENTED: Record<HallucinationCategory, string> = {
  fabricated_package: 'Package that does not exist',
  invented_api: 'Function that does not exist',
  non_existent_path: 'File that does not exist',
  contract_fabrication: 'Made-up interface',
};

/** One word for how an attempt ended. Without tests nobody knows if the answer was right. */
export function attemptOutcome(trial: EvalTrial | null, tested = true): { label: string; tone: Tone } {
  if (!trial) return { label: 'Not run', tone: 'plain' };
  if (trial.wasDowngraded) return { label: 'Not counted, another model answered', tone: 'warn' };
  switch (trial.status) {
    case 'passed':
      if (!tested) return { label: 'Answered, not tested', tone: 'plain' };
      return { label: 'Solved', tone: 'good' };
    case 'failed':
      if (trial.errorCode === 'timeout') return { label: 'Ran out of time', tone: 'bad' };
      if (trial.errorCode === 'spend_limit') return { label: 'Hit its spend limit', tone: 'bad' };
      if (!tested) return { label: 'Not tested', tone: 'plain' };
      return { label: 'Not solved', tone: 'bad' };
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
  const left = start.setting ? settingKey(start.setting) : (view.best ? settingKey(view.best.setting) : keys[0]);
  const outcomes = (key: string, caseId: string) =>
    view.results.find((one) => settingKey(one.setting) === key)?.perTask[caseId]?.outcomes ?? {};
  const favourite = view.best ? settingKey(view.best.setting) : null;
  const others = [...(favourite ? [favourite] : []), ...keys].filter((k) => k !== left);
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
  return props.start ? <Audit {...props} start={props.start} /> : null;
}

function Audit({ run, view, start, onClose, canExplain, onExplained }: EvalTrialAuditDrawerProps & { start: AuditStart }) {
  const first = useMemo(() => startingPair(view, run, start), [start]); // eslint-disable-line react-hooks/exhaustive-deps
  const [caseId, setCaseId] = useState(first.caseId);
  const [left, setLeft] = useState(first.left);
  const [right, setRight] = useState(first.right);
  const [attempt, setAttempt] = useState(first.attempt);
  useEffect(() => {
    setCaseId(first.caseId);
    setLeft(first.left);
    setRight(first.right);
    setAttempt(first.attempt);
  }, [first]);

  const task = run.cases.find((c) => c.caseId === caseId) ?? null;
  const attempts = Math.max(1, ...run.trials.filter((t) => t.caseId === caseId).map((t) => t.attempt));
  const find = (key: string) =>
    run.trials.find((t) => t.caseId === caseId && t.attempt === Number(attempt) && settingKey(t) === key) ?? null;
  const tested = !task || isTestedCase(task, run.harness);
  const single = view.results.length < 2;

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
          <label className="block min-w-0 flex-[1_1_260px]">
            <span className="ledger-label">Task</span>
            <select
              data-testid="eval-audit-task"
              value={caseId}
              onChange={(e) => {
                setCaseId(e.target.value);
                setAttempt('1');
              }}
              className="ledger-input"
            >
              {run.cases.map((c) => (
                <option key={c.caseId} value={c.caseId}>
                  {c.title}
                </option>
              ))}
            </select>
          </label>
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
        </div>
        {task ? (
          <details className="rounded-xl border border-line bg-paper">
            <summary className="cursor-pointer px-3.5 py-2.5 text-small font-medium text-ink">What the model was asked to do</summary>
            <p className="border-t border-line px-3.5 py-3 text-small whitespace-pre-wrap text-mid">{task.promptText}</p>
          </details>
        ) : null}
        <div className={cn('grid grid-cols-1 gap-4', !single && 'lg:grid-cols-2')}>
          <Side side="left" view={view} chosen={left} onChoose={setLeft} trial={find(left)} tested={tested} canExplain={canExplain} onExplained={onExplained} />
          {single ? null : (
            <Side side="right" view={view} chosen={right} onChoose={setRight} trial={find(right)} tested={tested} canExplain={canExplain} onExplained={onExplained} />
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
  canExplain,
  onExplained,
}: {
  side: 'left' | 'right';
  view: EvalView;
  chosen: string;
  onChoose: (key: string) => void;
  trial: EvalTrial | null;
  tested: boolean;
  canExplain: boolean;
  onExplained: (trialId: string, explanation: string) => void;
}) {
  const { pushToast } = useToast();
  const [asking, setAsking] = useState(false);
  const result: SettingResult | undefined = view.results.find((r) => settingKey(r.setting) === chosen);
  const outcome = attemptOutcome(trial, tested);
  const failed = tested && trial?.status === 'failed';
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
      <div className="flex items-center gap-2.5">
        {result ? <ModelDot color={view.models.colorOf(result.setting.modelId)} /> : null}
        <select
          aria-label={side === 'left' ? 'First setting' : 'Second setting'}
          value={chosen}
          onChange={(e) => onChoose(e.target.value)}
          className="ledger-input min-w-0 flex-1 font-semibold"
        >
          {view.results.map((r) => (
            <option key={settingKey(r.setting)} value={settingKey(r.setting)}>
              {fullSetting(r)}
            </option>
          ))}
        </select>
        <Chip tone={outcome.tone}>{outcome.label}</Chip>
      </div>

      {trial && trial.status !== 'pending' && trial.status !== 'skipped' ? (
        <>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-xl bg-paper px-3.5 py-3 sm:grid-cols-4">
            {[
              ['Cost', usd(trial.costUsd)],
              ['Time', duration(trial.latencyMs)],
              ['Steps', steps(trial.stepsCount || trial.turnsCount)],
              trial.testsTotal > 0
                ? ['Tests passed', `${trial.testsPassed} of ${trial.testsTotal}`]
                : ['Tokens', tokens(trial.inputTokens + trial.outputTokens + trial.thinkingTokens)],
            ].map(([label, value]) => (
              <div key={label}>
                <dt className="text-caption text-muted">{label}</dt>
                <dd className="font-mono-tabular text-body font-semibold text-secondary-ink">{value}</dd>
              </div>
            ))}
          </dl>

          {trial.testsFailedNames.length > 0 ? (
            <div data-testid={`eval-audit-failed-tests-${side}`}>
              <h3 className="text-small font-semibold text-secondary-ink">
                {trial.testsFailedNames.length === 1 ? 'Hidden test that failed' : 'Hidden tests that failed'}
              </h3>
              <ul className="mt-1.5 max-h-40 space-y-1 overflow-y-auto">
                {trial.testsFailedNames.map((test, i) => (
                  <li key={i} className="flex items-start gap-2 text-small text-ink">
                    <span aria-hidden="true" className="mt-[7px] size-1.5 shrink-0 rounded-full bg-bad-fill" />
                    <span className="min-w-0 break-words">{test}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {trial.failureReason ? (
            <p
              className={`rounded-xl px-3.5 py-2.5 text-small break-words text-ink ${
                trial.status === 'passed' ? 'bg-warn-soft/45' : 'bg-bad-soft/60'
              }`}
            >
              {trial.failureReason}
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

          {trial.finalDiff ? (
            <DiffView diff={trial.finalDiff} label={`Code change by ${name}`} />
          ) : trial.finalOutputText ? (
            <pre className="max-h-[460px] overflow-auto rounded-xl border border-line bg-paper p-3 text-caption leading-5 whitespace-pre-wrap text-ink">
              {trial.finalOutputText}
            </pre>
          ) : (
            <p className="rounded-xl border border-dashed border-line-strong px-4 py-6 text-center text-small text-muted">
              It did not change any file.
            </p>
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
