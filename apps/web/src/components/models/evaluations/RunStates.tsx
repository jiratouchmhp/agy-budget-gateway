import { useEffect, useId, useState, type ReactNode } from 'react';
import { Hourglass, Play, RotateCcw, Square, TerminalSquare } from 'lucide-react';
import {
  EVAL_HARD_MAX_BUDGET_USD,
  isScoredTrial,
  isTestedCase,
  settingKey,
  type EvalRunDetail,
  type EvalSetting,
} from '@agy/shared';
import { getEvalRunDetail, resumeEvalRun } from '../../../api/evals';
import { useDisplayCurrency } from '../../../session';
import { formatCurrency, pluralize } from '../../../utils/format';
import { Callout } from '../../ui/Callout';
import { Card } from '../../ui/Card';
import { IconTile } from '../../ui/Chip';
import { CountUp } from '../../ui/CountUp';
import { EmptyArt } from '../../ui/EmptyArt';
import { Legend } from '../../ui/Bars';
import { BUDGET_CAPPED_STATE, canContinue, runPhase, usd, usdShort, type RunModels } from './evalModel';
import { EffortTag, ModelDot } from './parts';

/** No run yet, and the test runner is ready. */
export function FirstRun({ taskCount, onStart }: { taskCount: number; onStart?: (from: 'scratch' | 'logs') => void }) {
  return (
    <Card label="No evaluations yet" testId="eval-empty">
      <EmptyArt
        scene="chart"
        title="Find the best model and effort for your team"
        detail="Each setting solves the same coding tasks. You see which one solves the most, and what it costs."
        action={
          onStart ? (
            <div className="flex flex-wrap justify-center gap-2">
              <button
                type="button"
                data-testid="eval-empty-start-scratch"
                onClick={() => onStart('scratch')}
                className="ledger-btn-primary"
              >
                <Play className="size-3.5" aria-hidden="true" />
                {taskCount > 0 ? `Run the ${taskCount}-task comparison` : 'Start an evaluation'}
              </button>
              <button
                type="button"
                data-testid="eval-empty-start-logs"
                onClick={() => onStart('logs')}
                className="ledger-btn-secondary"
              >
                Use your developers' work
              </button>
            </div>
          ) : undefined
        }
      />
    </Card>
  );
}

/** Nothing can run until an operator deploys the test runner. */
export function RunnerMissing({ compact }: { compact: boolean }) {
  const text = 'Evaluations need the test runner. See Operations > Evaluation runner in the docs.';
  if (compact) {
    return (
      <Callout tone="warn" testId="eval-runner-missing" title="New evaluations are off">
        {text} Finished runs still open.
      </Callout>
    );
  }
  return (
    <Card label="Test runner is not set up" testId="eval-runner-missing">
      <div className="mx-auto flex max-w-lg flex-col items-center px-4 py-10 text-center">
        <IconTile icon={TerminalSquare} tone="warn" size="lg" />
        <h2 className="mt-4 text-title font-semibold text-secondary-ink">Set up the test runner first</h2>
        <p className="mt-1.5 text-body text-mid">{text}</p>
        <p className="mt-1 text-small text-muted">
          It runs the Antigravity CLI on each task in a closed environment, with no internet access.
        </p>
      </div>
    </Card>
  );
}

const DONE = ['passed', 'failed', 'error', 'skipped', 'budget_capped'];

/** A run that is starting or going: how far it is and what it has spent. */
export function RunProgress({
  run,
  models,
  busy,
  onCancel,
  onResume,
}: {
  run: EvalRunDetail;
  models: RunModels;
  busy: string | null;
  onCancel?: () => void;
  onResume?: () => void;
}) {
  useDisplayCurrency();
  const starting = runPhase(run) === 'starting';
  const paused = canContinue(run);
  const total = Math.max(run.totalTrials, run.trials.length);
  const done = run.trials.filter((t) => DONE.includes(t.status)).length || run.completedTrials;
  const untested = new Set(run.cases.filter((c) => !isTestedCase(c, run.harness)).map((c) => c.caseId));
  const hasCapped = run.trials.some((t) => t.status === 'budget_capped');
  const working = run.trials.filter((t) => t.status === 'running').length;
  const settings: EvalSetting[] = run.settings.length > 0 ? run.settings : [...new Map(
    run.trials.map((t) => [settingKey(t), { modelId: t.modelId, effort: t.effort }]),
  ).values()];

  return (
    <Card label="Run in progress" testId={starting ? 'eval-starting' : 'eval-running'}>
      <div className="flex flex-wrap items-start justify-between gap-4 py-1">
        <div className="flex min-w-0 items-start gap-3.5">
          <IconTile icon={Hourglass} size="lg" />
          <div className="min-w-0" aria-live="polite">
            <h2 className="text-title font-semibold tracking-[-0.025em] text-secondary-ink">
              {paused
                ? 'The test runner stopped'
                : starting
                  ? 'Starting the test runner'
                  : 'Run in progress'}
            </h2>
            <p className="mt-0.5 text-body text-mid">
              {paused
                ? `Finished attempts are kept. ${onResume ? 'Continue the run to do the rest.' : 'Someone who can start evaluations can continue it.'}`
                : starting
                  ? 'This takes about a minute. You can close this page, the run keeps going.'
                  : 'You can close this page, the run keeps going. Results appear when it ends.'}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {paused && onResume ? (
            <button type="button" data-testid="btn-resume-eval-run" aria-busy={busy === 'resume'} disabled={busy !== null} onClick={onResume} className="ledger-btn-primary">
              Continue run
            </button>
          ) : null}
          {onCancel ? (
            <button type="button" data-testid="btn-cancel-eval-run" aria-busy={busy === 'cancel'} disabled={busy !== null} onClick={onCancel} className="ledger-btn-secondary">
              <Square className="size-3" aria-hidden="true" />
              Cancel run
            </button>
          ) : null}
        </div>
      </div>

      <div className="mt-5 grid grid-cols-1 gap-5 sm:grid-cols-2">
        <Bar
          label="Attempts done"
          value={<CountUp value={done} format={(n) => Math.round(n).toLocaleString('en-US')} />}
          of={total.toLocaleString('en-US')}
          share={total > 0 ? done / total : 0}
          color="var(--viz-1)"
          testId="eval-progress-attempts"
        />
        <Bar
          label="Money spent"
          value={<CountUp value={run.totalCostUsd} format={usd} />}
          of={usdShort(run.maxBudgetUsd)}
          share={run.maxBudgetUsd > 0 ? run.totalCostUsd / run.maxBudgetUsd : 0}
          color={run.totalCostUsd >= run.maxBudgetUsd * 0.85 ? 'var(--warn-fill)' : 'var(--viz-2)'}
          testId="eval-progress-spend"
        />
      </div>

      {!starting && settings.length > 0 ? (
        <div className="mt-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-small font-semibold text-secondary-ink">Progress of each setting</h3>
            <Legend
              items={[
                { label: 'Solved', color: 'var(--good-fill)' },
                { label: 'Not solved', color: 'var(--hot-fill)' },
                ...(untested.size > 0 ? [{ label: 'Answered, not tested', color: 'var(--viz-1)' }] : []),
                ...(hasCapped ? [{ label: BUDGET_CAPPED_STATE.label, color: 'var(--warn-fill)' }] : []),
                { label: 'No result', color: 'var(--viz-0)' },
                { label: `Working now${working > 0 ? ` (${working})` : ''}`, color: 'var(--heat-3)' },
                { label: 'Waiting', color: 'var(--line-strong)' },
              ]}
            />
          </div>
          <ul className="mt-3 grid grid-cols-1 gap-x-8 gap-y-2.5 lg:grid-cols-2">
            {settings.map((s) => {
              const own = run.trials.filter((t) => t.modelId === s.modelId && t.effort === s.effort);
              const count = (...status: string[]) => own.filter((t) => status.includes(t.status)).length;
              const scored = (tested: boolean, ...status: string[]) =>
                own.filter((t) => status.includes(t.status) && untested.has(t.caseId) !== tested).length;
              const parts = [
                { n: scored(true, 'passed'), color: 'var(--good-fill)' },
                { n: scored(true, 'failed'), color: 'var(--hot-fill)' },
                { n: scored(false, 'passed', 'failed'), color: 'var(--viz-1)' },
                { n: count('budget_capped'), color: 'var(--warn-fill)' },
                { n: count('error', 'skipped'), color: 'var(--viz-0)' },
                { n: count('running'), color: 'var(--heat-3)' },
              ];
              return (
                <li
                  key={settingKey(s)}
                  className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1.5 text-small sm:grid-cols-[minmax(0,190px)_1fr_auto]"
                >
                  <span className="col-span-2 flex min-w-0 items-center gap-2 font-medium text-ink sm:col-span-1">
                    <ModelDot color={models.colorOf(s.modelId)} />
                    <span className="truncate">{models.shortOf(s.modelId)}</span>
                    <EffortTag effort={s.effort} />
                  </span>
                  <span aria-hidden="true" className="flex h-2 gap-px overflow-hidden rounded-full bg-line-strong/50">
                    {parts.map((p, i) => (
                      <span
                        key={i}
                        className="h-full transition-[width] duration-500"
                        style={{ width: `${own.length > 0 ? (p.n / own.length) * 100 : 0}%`, background: p.color }}
                      />
                    ))}
                  </span>
                  <span className="font-mono-tabular text-caption text-muted">
                    {count(...DONE)} of {own.length}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </Card>
  );
}

function Bar({
  label,
  value,
  of,
  share,
  color,
  testId,
}: {
  label: string;
  value: ReactNode;
  of: string;
  share: number;
  color: string;
  testId: string;
}) {
  return (
    <div data-testid={testId}>
      <div className="flex items-baseline justify-between gap-2 text-small text-muted">
        <span>{label}</span>
        <span className="font-mono-tabular">
          <span className="text-lead font-semibold text-secondary-ink">{value}</span> of {of}
        </span>
      </div>
      <div aria-hidden="true" className="mt-1.5 h-2.5 overflow-hidden rounded-full bg-well">
        <div
          className="h-full rounded-full transition-[width] duration-700 ease-smooth"
          style={{ width: `${Math.min(100, Math.max(0, share * 100))}%`, background: color }}
        />
      </div>
    </div>
  );
}

/** The run is over, and not one attempt came to a result. */
export function NothingFinished({ onOpen }: { onOpen: () => void }) {
  return (
    <Card label="No attempt finished" testId="eval-nothing-finished">
      <EmptyArt
        scene="chart"
        title="No attempt finished"
        detail="Every attempt ended without a result, so there is nothing to compare."
        action={
          <button type="button" data-testid="btn-see-attempts" onClick={onOpen} className="ledger-btn-secondary">
            See the attempts
          </button>
        }
      />
    </Card>
  );
}

function defaultResumeLimit(floorUsd: number, hardCap: number): string {
  if (floorUsd >= hardCap - 1e-9) return String(hardCap);
  const bumped = Math.max(Math.ceil(floorUsd + 5), Math.ceil(floorUsd * 2));
  const chosen = Math.min(hardCap, bumped);
  if (chosen > floorUsd + 1e-9) return String(chosen);
  return String(Number(Math.min(hardCap, floorUsd + 1).toFixed(2)));
}

/** Why a run ended before every attempt was done. */
export function RunEnded({
  run,
  busy,
  maxBudgetUsd = EVAL_HARD_MAX_BUDGET_USD,
  canResume,
  onResume,
  onResumed,
  onRefresh,
}: {
  run: EvalRunDetail;
  busy: string | null;
  /** Organization hard spend cap for one run (defaults to $25). */
  maxBudgetUsd?: number;
  /** Whether the viewer is allowed to continue the run. Defaults to `Boolean(onResume || onResumed)`. */
  canResume?: boolean;
  onResume?: () => void;
  /** Called with refreshed run detail after continuing a spend-capped run succeeds. */
  onResumed?: (detail: EvalRunDetail) => void;
  /** Called when resuming fails so the UI reloads any limit or status saved before dispatch failed. */
  onRefresh?: () => void | Promise<void>;
}) {
  const { currency } = useDisplayCurrency();
  const isLocalCurrency = currency !== 'USD';
  const inputId = useId();
  const hardCap = Number.isFinite(maxBudgetUsd) && maxBudgetUsd > 0 ? maxBudgetUsd : EVAL_HARD_MAX_BUDGET_USD;
  const hardCapUsd = formatCurrency(hardCap, Number.isInteger(hardCap) ? 0 : 2);
  const floorUsd = Math.max(run.maxBudgetUsd, run.totalCostUsd);
  const roundedFloorUsd = Number(floorUsd.toFixed(2));
  const roundedHardCap = Number(hardCap.toFixed(2));
  const allowSameLimit = run.status === 'failed';
  const minNextUsd = allowSameLimit
    ? roundedFloorUsd
    : Number((Math.floor(floorUsd * 100 + 1e-9) / 100 + 0.01).toFixed(2));
  const atHardCap = !allowSameLimit && minNextUsd > roundedHardCap + 1e-9;
  const [nextLimit, setNextLimit] = useState(() =>
    allowSameLimit ? String(roundedFloorUsd) : defaultResumeLimit(floorUsd, hardCap),
  );
  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [resumedLimitUsd, setResumedLimitUsd] = useState<number | null>(null);

  useEffect(() => {
    setNextLimit(allowSameLimit ? String(roundedFloorUsd) : defaultResumeLimit(floorUsd, hardCap));
    setResumedLimitUsd(null);
  }, [run.runId, allowSameLimit, roundedFloorUsd, floorUsd, hardCap]);

  useEffect(() => {
    setResumeError(null);
  }, [run.runId]);

  const phase = runPhase(run);
  if (phase === 'finished' || phase === 'starting' || phase === 'running') return null;

  const left = run.trials.filter((t) => t.status === 'skipped' || t.status === 'pending').length;
  const requeueable = run.trials.filter(
    (t) =>
      (t.status === 'skipped' || t.status === 'pending' || t.status === 'running') &&
      !t.wasDowngraded &&
      !t.blockCategory &&
      t.errorCode !== 'blocked' &&
      (t.modelArmorVerdict ?? '').toUpperCase() !== 'BLOCKED',
  ).length;
  const missing = left > 0 ? `${pluralize(left, 'attempt')} did not run.` : '';
  const allowedToResume = canResume ?? Boolean(onResume || onResumed);
  const canContinueAtCap = phase === 'stopped_at_cap' && run.harness === 'agy' && requeueable > 0 && allowedToResume;

  const parsedLimit = Number(nextLimit);
  const roundedLimit =
    nextLimit.trim() !== '' && Number.isFinite(parsedLimit) ? Number(parsedLimit.toFixed(2)) : Number.NaN;
  const meetsFloor = allowSameLimit
    ? roundedLimit >= roundedFloorUsd - 1e-9
    : roundedLimit > floorUsd + 1e-9;
  const limitValid =
    !atHardCap && Number.isFinite(roundedLimit) && meetsFloor && roundedLimit <= roundedHardCap + 1e-9;
  const validationText = atHardCap
    ? null
    : !Number.isFinite(roundedLimit) || !meetsFloor
      ? allowSameLimit
        ? `Enter ${usdShort(roundedFloorUsd)} or more.`
        : `Enter more than ${usdShort(floorUsd)}.`
      : roundedLimit > roundedHardCap + 1e-9
        ? `The highest allowed limit is ${usdShort(hardCap)}.`
        : null;

  async function continueAtCap() {
    if (!limitValid) return;
    const targetUsd = roundedLimit;
    // Omit maxBudgetUsd when retrying a failed runner dispatch at the already-saved limit.
    const shouldSendLimit = !allowSameLimit || targetUsd > floorUsd + 1e-9;
    setResuming(true);
    setResumeError(null);
    try {
      await resumeEvalRun(run.runId, shouldSendLimit ? targetUsd : undefined);
      setResumedLimitUsd(targetUsd);
      if (onResumed) {
        const refreshed = await getEvalRunDetail(run.runId);
        onResumed(refreshed);
      }
    } catch (err) {
      setResumeError(err instanceof Error ? err.message : 'Could not continue the run. Please try again.');
      try {
        await onRefresh?.();
      } catch {
        // Keep the visible error even if the background refresh fails.
      }
    } finally {
      setResuming(false);
    }
  }

  const look = {
    stopped_at_cap: {
      title: `Stopped at the ${usdShort(run.maxBudgetUsd)} spend cap`,
      text: `${missing} Finished attempts are kept. ${
        requeueable === 0
          ? 'No remaining attempt can be run again.'
          : atHardCap
            ? `This run reached the ${usdShort(hardCap)} highest limit. Raise Spend caps to continue it.`
            : allowedToResume
              ? 'Raise the limit to run the rest.'
              : 'Someone who can start evaluations can raise the limit to continue it.'
      }`,
      tone: 'warn' as const,
    },
    failed_to_start: {
      title: 'The run did not start',
      text: run.statusReason ?? 'The test runner did not answer.',
      tone: 'bad' as const,
    },
    failed: {
      title: 'The run stopped early',
      text: `${run.statusReason ?? 'The test runner stopped.'} ${missing}`,
      tone: 'bad' as const,
    },
    canceled: {
      title: 'This run was canceled',
      text: `${missing} ${run.trials.some(isScoredTrial) ? 'The results below cover the attempts that finished.' : 'No attempt finished.'}`,
      tone: 'info' as const,
    },
  }[phase];
  const again = phase !== 'stopped_at_cap' && canContinue(run) && onResume;
  const isBusy = busy !== null || resuming;

  return (
    <Callout
      tone={look.tone}
      title={look.title}
      testId={`eval-ended-${phase.replace(/_/g, '-')}`}
      action={
        again ? (
          <button
            type="button"
            data-testid="btn-resume-eval-run"
            aria-busy={busy === 'resume'}
            disabled={busy !== null}
            onClick={onResume}
            className="ledger-btn-secondary ledger-btn-sm shrink-0"
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            {phase === 'failed_to_start' ? 'Try again' : 'Continue run'}
          </button>
        ) : undefined
      }
    >
      <p>{look.text.trim()}</p>
      {canContinueAtCap ? (
        <div className="mt-2.5 space-y-1.5" data-testid="eval-resume-at-cap">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={inputId} className="text-caption font-medium text-mid">
              {isLocalCurrency ? `New limit in USD (up to ${hardCapUsd})` : `New limit (up to ${hardCapUsd})`}
            </label>
            <span className="flex h-8 w-[88px] items-center rounded-lg border border-line-strong bg-card px-2 text-small font-semibold text-secondary-ink focus-within:border-plot">
              <span aria-hidden="true">$</span>
              <input
                id={inputId}
                type="number"
                inputMode="decimal"
                data-testid="eval-resume-budget-input"
                aria-label="New spend limit in US dollars"
                aria-invalid={!limitValid && !atHardCap}
                min={minNextUsd}
                max={hardCap}
                step="1"
                disabled={isBusy || atHardCap}
                value={nextLimit}
                onChange={(e) => {
                  setNextLimit(e.target.value);
                  setResumeError(null);
                  setResumedLimitUsd(null);
                }}
                className="w-full min-w-0 [appearance:textfield] bg-transparent font-mono-tabular outline-none disabled:opacity-50 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
              />
            </span>
            <button
              type="button"
              data-testid="btn-resume-eval-run"
              aria-busy={resuming || busy === 'resume'}
              disabled={isBusy || !limitValid || atHardCap}
              onClick={() => void continueAtCap()}
              className="ledger-btn-primary ledger-btn-sm shrink-0"
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              {resuming ? 'Continuing…' : 'Continue run'}
            </button>
          </div>
          {validationText ? <p className="text-caption text-bad">{validationText}</p> : null}
          {resumeError ? (
            <p role="alert" data-testid="eval-resume-error" className="text-caption text-bad">
              {resumeError}
            </p>
          ) : null}
          {resumedLimitUsd !== null ? (
            <p data-testid="eval-resume-started" className="text-caption text-good">
              Continuing the run with a {usdShort(resumedLimitUsd)} limit. Finished attempts are kept.
            </p>
          ) : null}
        </div>
      ) : null}
    </Callout>
  );
}

