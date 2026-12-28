import { useState } from 'react';
import { settingKey, type EvalSetting, type SettingResult } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { pluralize } from '../../../utils/format';
import { Card } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import { Segmented } from '../../ui/KpiTabs';
import { Table, Th } from '../../ui/Table';
import { duration, percent, steps, tokens, usd, type EvalView } from './evalModel';
import { EffortTag, ModelDot, fullSetting } from './parts';

/** Every setting in the run. Only a run with a winner is ranked. */
export function SettingsTable({
  view,
  onOpen,
}: {
  view: EvalView;
  onOpen: (setting: EvalSetting) => void;
}) {
  const [mode, setMode] = useState<'all' | 'per_model'>('all');
  const ranked = view.best !== null;
  const several = new Set(view.results.map((r) => r.setting.modelId)).size < view.results.length;
  const seen = new Set<string>();
  // Results come best score first, so the first row of a model is its best one.
  const rows = view.results
    .map((r, i) => ({ r, place: i + 1 }))
    .filter(({ r }) => {
      if (mode === 'all') return true;
      if (seen.has(r.setting.modelId)) return false;
      seen.add(r.setting.modelId);
      return true;
    });

  const faded = ranked && rows.some(({ r }) => r.beaten);
  const finding = !ranked
    ? 'Click a row to see the code it wrote.'
    : faded
      ? 'For each faded row, another setting is as good or better on both score and cost.'
      : 'A higher score costs more in every row here.';

  return (
    <Card
      flush
      title={ranked ? 'All settings, ranked' : view.hasEffort ? 'All settings' : 'All models'}
      finding={finding}
      testId="eval-settings"
      action={
        several ? (
          <Segmented
            label="Rows to show"
            value={mode}
            onChange={setMode}
            options={[
              { id: 'all', label: 'Every effort', testId: 'eval-rows-all' },
              { id: 'per_model', label: 'Best per model', testId: 'eval-rows-model' },
            ]}
          />
        ) : undefined
      }
    >
      <Table bare label="Results for each setting" minWidth={860} testId="eval-settings-table">
        <thead>
          <tr>
            {ranked ? <Th className="w-10">#</Th> : null}
            <Th>Model</Th>
            <Th>Attempts solved</Th>
            <Th align="right">Cost per task</Th>
            <Th align="right">Time per task</Th>
            <Th align="right">Tokens</Th>
            <Th align="right">Steps</Th>
            <Th align="right">Invented code</Th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ r, place }) => {
            const best = view.best === r;
            const dim = ranked && r.beaten;
            const none = r.attempts === 0;
            return (
              <tr
                key={settingKey(r.setting)}
                data-testid={`eval-row-${settingKey(r.setting)}`}
                data-beaten={dim || undefined}
                data-selected={best || undefined}
                onClick={() => onOpen(r.setting)}
                className={cn('cursor-pointer font-mono-tabular', dim ? 'text-muted' : 'text-ink')}
              >
                {ranked ? <td>{none ? '' : place}</td> : null}
                <td className="whitespace-nowrap">
                  <span className="flex items-center gap-2">
                    <ModelDot color={view.models.colorOf(r.setting.modelId)} className={dim ? 'opacity-50' : undefined} />
                    <button
                      type="button"
                      aria-label={`${fullSetting(r)}. See its attempts`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpen(r.setting);
                      }}
                      className="rounded font-semibold hover:underline"
                    >
                      {r.displayName}
                    </button>
                    <EffortTag effort={r.setting.effort} />
                    {best ? <Chip tone="good">Best value</Chip> : null}
                    {r.stoppedCount > 0 ? (
                      <Chip tone="warn" title={`${pluralize(r.stoppedCount, 'attempt')} ran out of time or money. They count as not solved.`}>
                        {r.stoppedCount} hit a limit
                      </Chip>
                    ) : null}
                  </span>
                </td>
                {none ? (
                  <td colSpan={6} className="text-muted">
                    No finished attempts
                  </td>
                ) : (
                  <>
                    <td className="whitespace-nowrap">
                      <Solved result={r} color={view.models.colorOf(r.setting.modelId)} dim={dim} ranked={ranked} />
                    </td>
                    <td className="text-right">{usd(r.costPerTaskUsd)}</td>
                    <td className="text-right">{duration(r.timePerTaskMs)}</td>
                    <td className="text-right">{tokens(r.tokensPerTask)}</td>
                    <td className="text-right">{steps(r.stepsPerTask)}</td>
                    <td className="text-right">{r.inventedCount || 'None'}</td>
                  </>
                )}
              </tr>
            );
          })}
        </tbody>
      </Table>
      <p className="border-t border-line px-[18px] py-2.5 text-caption text-muted">
        The thin line on each bar is the likely range.
        {view.notCounted > 0
          ? ` ${pluralize(view.notCounted, 'attempt')} ended without a result and ${view.notCounted === 1 ? 'is' : 'are'} not counted.`
          : ''}
      </p>
    </Card>
  );
}

function Solved({ result, color, dim, ranked }: { result: SettingResult; color: string; dim: boolean; ranked: boolean }) {
  const [low, high] = result.range;
  const range = `Likely range ${percent(low)} to ${percent(high)}`;
  return (
    <span className="flex items-center gap-2.5" title={range}>
      <span aria-hidden="true" className="relative block h-2.5 w-[92px] shrink-0 rounded-full bg-well">
        <span
          className={cn('anim-grow-x absolute inset-y-0 left-0 rounded-full', dim && 'opacity-35')}
          style={{ width: `${result.solveRate * 100}%`, background: color }}
        />
        <span
          className="absolute top-1/2 h-2 -translate-y-1/2 border-x-2 border-ink/70 before:absolute before:inset-x-0 before:top-1/2 before:h-0.5 before:-translate-y-1/2 before:bg-ink/70"
          style={{ left: `${low * 100}%`, width: `${Math.max(0, high - low) * 100}%` }}
        />
      </span>
      <span className="font-semibold">
        {ranked ? percent(result.solveRate) : `${result.solved} of ${result.attempts}`}
      </span>
      <span className="sr-only">{range}</span>
    </span>
  );
}
