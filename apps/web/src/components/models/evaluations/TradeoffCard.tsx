import { useMemo, useState } from 'react';
import { settingKey, type SettingResult } from '@agy/shared';
import { Card } from '../../ui/Card';
import { Segmented } from '../../ui/KpiTabs';
import { SeriesPathChart, type PathSeries } from '../../viz';
import {
  MEASURES,
  byEffort,
  duration,
  effortText,
  percent,
  steps,
  tokens,
  usd,
  type EvalView,
  type Measure,
} from './evalModel';

/** One line per model, from its lowest to its highest effort. */
export function effortSeries(view: EvalView, measure: Measure): PathSeries[] {
  const { value, axis } = MEASURES[measure];
  const byModel = new Map<string, SettingResult[]>();
  for (const r of view.results) {
    if (r.attempts > 0) byModel.set(r.setting.modelId, [...(byModel.get(r.setting.modelId) ?? []), r]);
  }
  return [...byModel].map(([modelId, rows]) => ({
    id: modelId,
    label: view.models.nameOf(modelId),
    color: view.models.colorOf(modelId),
    points: rows.sort(byEffort).map((r) => ({
      id: settingKey(r.setting),
      label: effortText(r.setting.effort),
      x: value(r),
      y: r.solveRate * 100,
      ring: view.best === r,
      detail: [
        { label: 'Attempts solved', value: `${r.solved} of ${r.attempts}` },
        { label: 'Likely range', value: `${percent(r.range[0])} to ${percent(r.range[1])}` },
        { label: MEASURES.cost.axis, value: usd(r.costPerTaskUsd) },
        { label: MEASURES.time.axis, value: duration(r.timePerTaskMs) },
        { label: MEASURES.tokens.axis, value: tokens(r.tokensPerTask) },
        { label: MEASURES.steps.axis, value: steps(r.stepsPerTask) },
      ].filter((row) => row.label !== axis),
    })),
  }));
}

/** Score against cost, time, tokens or steps for every setting. */
export function TradeoffCard({ view, span }: { view: EvalView; span: 4 | 8 | 12 }) {
  const [measure, setMeasure] = useState<Measure>('cost');
  const m = MEASURES[measure];
  const series = useMemo(() => effortSeries(view, measure), [view, measure]);
  const levels = view.results.filter((r) => r.attempts > 0 && r.setting.effort !== 'default').sort(byEffort);
  const low = levels[0] && effortText(levels[0].setting.effort);
  const high = levels.length > 0 ? effortText(levels[levels.length - 1].setting.effort) : '';
  const finding =
    low && low !== high
      ? `Up and to the left is better. Each line is one model, from ${low} to ${high}.`
      : 'Up and to the left is better. Each dot is one model.';
  return (
    <Card
      span={span}
      wide
      title={low && low !== high ? `${m.title} at every effort level` : m.title}
      finding={finding}
      testId="eval-tradeoff"
      action={
        <Segmented
          label="Compare the score with"
          testId="eval-measure"
          value={measure}
          onChange={setMeasure}
          options={(Object.keys(MEASURES) as Measure[]).map((id) => ({
            id,
            label: MEASURES[id].label,
            testId: `eval-measure-${id}`,
          }))}
        />
      }
    >
      <SeriesPathChart
        label={`Attempts solved and ${m.axis.toLowerCase()} for each setting`}
        height={372}
        series={series}
        yLabel="Attempts solved"
        yKind="percent"
        xLabel={m.axis}
        xFormat={m.format}
        xTickFormat={m.tick}
        xScale={m.scale}
        xTicks={m.ticks}
        frontier={
          view.best
            ? { x: 'lower', y: 'higher', label: `Best trade-offs: nothing else scores higher ${m.less}` }
            : undefined
        }
        seriesHead="Model"
        pointHead="Effort"
        testId="eval-tradeoff-chart"
      />
    </Card>
  );
}
