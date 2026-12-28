import { useMemo, useState, type CSSProperties } from 'react';
import { ArrowRight } from 'lucide-react';
import { effortSteps, type EffortStep } from '@agy/shared';
import { Card } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import { byEffort, effortText, usd, usdRound, type EvalView } from './evalModel';
import { ModelDot } from './parts';

export const MONTHLY_TASKS = [500, 2000, 10_000, 50_000] as const;

const VERDICT: Record<EffortStep['verdict'], { label: string; tone: 'good' | 'plain' | 'bad' }> = {
  worth_it: { label: 'Solves more', tone: 'good' },
  no_clear_gain: { label: 'No clear gain', tone: 'plain' },
  worse: { label: 'Solves less', tone: 'bad' },
};

const signed = (n: number, text: string) => `${n < 0 ? '−' : '+'}${text}`;

/** Models in the run that were tested at two or more effort levels. */
export function modelsWithLevels(view: EvalView): string[] {
  const counts = new Map<string, number>();
  for (const r of view.results) {
    if (r.attempts > 0) counts.set(r.setting.modelId, (counts.get(r.setting.modelId) ?? 0) + 1);
  }
  return [...counts].filter(([, n]) => n > 1).map(([id]) => id);
}

/** What each step up in effort buys and costs, for one model. Without a winner it only shows what was measured. */
export function EffortWorthCard({ view, span }: { view: EvalView; span: 4 | 8 | 12 }) {
  const ids = modelsWithLevels(view);
  const bestId = view.best?.setting.modelId;
  const sure = view.best !== null;
  const [picked, setPicked] = useState<string | null>(null);
  const [tasks, setTasks] = useState<number>(2000);
  const modelId = picked && ids.includes(picked) ? picked : bestId && ids.includes(bestId) ? bestId : ids[0];

  const levels = useMemo(
    () => view.results.filter((r) => r.setting.modelId === modelId && r.attempts > 0).sort(byEffort),
    [view, modelId],
  );
  const steps = useMemo(() => (modelId ? effortSteps(view.results, modelId) : []), [view, modelId]);
  if (!modelId) return null;

  const color = view.models.colorOf(modelId);
  const mostSolved = Math.max(...steps.map((s) => Math.abs(s.solvedDelta)), 0);
  const mostCost = Math.max(...steps.map((s) => Math.abs(s.costDeltaUsd)), 0);
  const mostMonthly = Math.max(...levels.map((r) => r.costPerTaskUsd), 0);

  return (
    <Card
      span={span}
      wide
      title={sure ? 'Is more effort worth it?' : 'What more effort changed'}
      finding={sure ? null : 'This run has no winner, so do not plan spend with these numbers.'}
      testId="eval-effort-worth"
    >
      <label className="-mt-2 inline-flex max-w-full items-center gap-1.5 self-start text-small text-mid">
        <ModelDot color={color} className="size-2" />
        <span className="sr-only">Model</span>
        <select
          data-testid="eval-effort-model"
          value={modelId}
          onChange={(e) => setPicked(e.target.value)}
          className="max-w-full min-w-0 truncate rounded-md bg-transparent py-1 pl-0.5 text-small text-mid hover:text-ink"
        >
          {ids.map((id) => (
            <option key={id} value={id}>
              {view.models.nameOf(id)}
            </option>
          ))}
        </select>
      </label>

      <ol key={modelId} className="mt-2.5 space-y-3.5">
        {steps.map((step) => {
          const verdict = VERDICT[step.verdict];
          const extra = step.to.solved - step.from.solved;
          const points = Math.round(step.solvedDelta * 100);
          const gain =
            step.to.attempts === step.from.attempts
              ? signed(extra, `${Math.abs(extra)} solved`)
              : signed(points, `${Math.abs(points)} points`);
          return (
            <li key={step.to.setting.effort} data-testid={`eval-step-${step.to.setting.effort}`}>
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-small font-semibold text-secondary-ink">
                  {effortText(step.from.setting.effort)}
                  <ArrowRight className="size-3.5 text-muted" strokeWidth={1.75} aria-label="to" />
                  {effortText(step.to.setting.effort)}
                </span>
                {sure ? <Chip tone={verdict.tone}>{verdict.label}</Chip> : null}
              </div>
              <Meter
                text={gain}
                share={mostSolved > 0 ? Math.abs(step.solvedDelta) / mostSolved : 0}
                color={step.solvedDelta < 0 ? 'var(--bad-fill)' : color}
              />
              <Meter
                text={signed(step.costDeltaUsd, usd(Math.abs(step.costDeltaUsd)))}
                share={mostCost > 0 ? Math.abs(step.costDeltaUsd) / mostCost : 0}
                color="var(--viz-0)"
              />
            </li>
          );
        })}
      </ol>

      {sure ? (
        <div className="mt-4 border-t border-line pt-3.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-small font-semibold text-secondary-ink">Monthly cost</h3>
            <select
              aria-label="Tasks per month"
              data-testid="eval-monthly-tasks"
              value={tasks}
              onChange={(e) => setTasks(Number(e.target.value))}
              className="rounded-full border border-line bg-card py-0.5 pl-2.5 text-caption font-semibold text-mid hover:border-line-strong"
            >
              {MONTHLY_TASKS.map((n) => (
                <option key={n} value={n}>
                  {n.toLocaleString('en-US')} tasks
                </option>
              ))}
            </select>
          </div>
          <ul
            className="mt-3 grid items-end gap-2.5"
            style={{ gridTemplateColumns: `repeat(${levels.length}, minmax(0, 1fr))` }}
          >
            {levels.map((r, i) => {
              const isBest = view.best === r;
              return (
                <li key={r.setting.effort} className="min-w-0 text-center text-caption text-muted">
                  <span className="block truncate font-mono-tabular font-semibold text-ink">
                    {usdRound(r.costPerTaskUsd * tasks)}
                  </span>
                  <span
                    aria-hidden="true"
                    className="anim-grow-y my-1 block rounded-t-[5px]"
                    style={
                      {
                        height: Math.max(4, mostMonthly > 0 ? (r.costPerTaskUsd / mostMonthly) * 52 : 4),
                        background: isBest ? color : 'var(--viz-0)',
                        '--d': `${i * 60}ms`,
                      } as CSSProperties
                    }
                  />
                  {effortText(r.setting.effort)}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </Card>
  );
}

function Meter({ text, share, color }: { text: string; share: number; color: string }) {
  return (
    <div className="mt-1 grid grid-cols-[84px_1fr] items-center gap-2 text-small text-muted">
      <span className="font-mono-tabular">{text}</span>
      <span aria-hidden="true" className="block h-[7px] overflow-hidden rounded-full bg-well">
        <span
          className="anim-grow-x block h-full rounded-full"
          style={{ width: `${Math.round(share * 100)}%`, background: color }}
        />
      </span>
    </div>
  );
}
