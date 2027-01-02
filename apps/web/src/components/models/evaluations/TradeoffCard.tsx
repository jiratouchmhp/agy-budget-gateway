import { useMemo, useState } from 'react';
import {
  EVAL_CHART_NOTES,
  EVAL_CHECK_LABELS,
  settingKey,
  tradeoffInsight,
  type EvalMeasure,
  type SettingResult,
} from '@agy/shared';
import { useDisplayCurrency } from '../../../session';
import { Card } from '../../ui/Card';
import { Segmented } from '../../ui/KpiTabs';
import { SeriesPathChart, type PathSeries } from '../../viz';
import { MEASURES, byEffort, effortText, isSolePick, percent, stepTicks, timeTicks, type EvalView } from './evalModel';

/** Up to this many dots each carry their full name. With more, a line is named once and its dots by effort. */
const FULL_NAMES = 5;
/** From this spread on, equal steps on the axis are equal factors, so that the cheap end stays readable. */
const WIDE_SPREAD = 4;

/** One line per model, from its lowest to its highest effort. Settings that solved nothing have no cost to show. */
export function effortSeries(view: EvalView, measure: EvalMeasure): PathSeries[] {
  const byModel = new Map<string, SettingResult[]>();
  for (const r of view.results) {
    if (r.attempts > 0 && (MEASURES[measure].value(r) ?? 0) > 0) {
      byModel.set(r.setting.modelId, [...(byModel.get(r.setting.modelId) ?? []), r]);
    }
  }
  return [...byModel].map(([modelId, rows]) => ({
    id: modelId,
    label: view.models.shortOf(modelId),
    color: view.models.colorOf(modelId),
    points: rows.sort(byEffort).map((r) => ({
      id: settingKey(r.setting),
      label: effortText(r.setting.effort),
      x: MEASURES[measure].value(r)!,
      y: r.solveRate * 100,
      range: [r.range[0] * 100, r.range[1] * 100] as const,
      ring: isSolePick(view, r),
      faded: r.ruledOutBy.length > 0,
      note: r.ruledOutBy.length > 0 ? `Ruled out: ${r.ruledOutBy.map((id) => EVAL_CHECK_LABELS[id].toLowerCase()).join(', ')}` : undefined,
      detail: [
        { label: 'Likely range', value: `${percent(r.range[0])} to ${percent(r.range[1])}` },
        { label: 'Attempts solved', value: `${r.solved} of ${r.attempts}` },
        ...(Object.keys(MEASURES) as EvalMeasure[])
          .filter((id) => id !== measure)
          .map((id) => ({ label: MEASURES[id].axis, value: MEASURES[id].format(MEASURES[id].value(r) ?? NaN) })),
      ],
    })),
  }));
}

/** Is paying more worth it? Solved tasks against cost, time, tokens or steps. */
export function TradeoffCard({ view, span }: { view: EvalView; span: 6 | 7 | 12 }) {
  const { currency, rate } = useDisplayCurrency();
  const [measure, setMeasure] = useState<EvalMeasure>('cost');
  const m = MEASURES[measure];
  const series = useMemo(() => effortSeries(view, measure), [view, measure, currency, rate]);
  const xs = series.flatMap((s) => s.points.map((p) => p.x));
  const wide = xs.length > 0 && Math.max(...xs) > Math.min(...xs) * WIDE_SPREAD;
  const sTicks = measure === 'steps' && !wide ? stepTicks(xs) : undefined;
  const stepHasDecimal = Boolean(sTicks?.some((t) => !Number.isInteger(t)));
  const xTickFormat =
    measure === 'steps' && sTicks ? (v: number) => (stepHasDecimal ? v.toFixed(1) : String(Math.round(v))) : m.tick;
  const xTicks = measure === 'time' ? timeTicks(xs, wide) : sTicks;
  return (
    <Card
      span={span}
      wide
      title={tradeoffInsight(view.results, measure, view.names)}
      testId="eval-tradeoff"
      action={
        <Segmented
          label="Compare the solved tasks with"
          testId="eval-measure"
          value={measure}
          onChange={setMeasure}
          options={(Object.keys(MEASURES) as EvalMeasure[]).map((id) => ({
            id,
            label: MEASURES[id].label,
            testId: `eval-measure-${id}`,
          }))}
        />
      }
    >
      <SeriesPathChart
        label={`Tasks solved and ${m.axis.toLowerCase()} for each setting. Up and to the left is better`}
        height={xs.length > 9 ? 400 : xs.length > FULL_NAMES ? 350 : 312}
        series={series}
        yLabel="Solved"
        yKind="percent"
        xLabel={wide ? `${m.axis} (spaced by multiples)` : m.axis}
        xFormat={m.format}
        xTickFormat={xTickFormat}
        xScale={wide ? 'log' : 'linear'}
        xTicks={xTicks}
        better={{ x: 'lower', y: 'higher', label: 'Better' }}
        fullNames={xs.length <= FULL_NAMES}
        className="[&:has([data-viz-table])_[data-chart-only]]:hidden"
        header={
          <p data-chart-only="" className="flex items-center gap-2 text-small text-muted">
            <span aria-hidden="true" className="h-4 w-[7px] shrink-0 rounded-full bg-viz-1/20" />
            {xs.length >= 6 && view.best && isSolePick(view, view.best)
              ? 'Pale bar shows the recommended likely range. Hover any dot for its range.'
              : EVAL_CHART_NOTES.range}
          </p>
        }
        seriesHead="Model"
        pointHead="Effort"
        testId="eval-tradeoff-chart"
      />
    </Card>
  );
}
