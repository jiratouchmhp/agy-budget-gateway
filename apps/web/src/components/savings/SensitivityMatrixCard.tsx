import { useMemo, useState } from 'react';
import type { WhatIfBaseline } from '@agy/shared';
import { Grid2x2 } from 'lucide-react';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { MatrixHeatmap, formatMoney, formatMoneyShort } from '../viz';
import {
  CACHE_GRID_STEPS,
  MAX_SLIDER_SHIFT_PCT,
  SHIFT_GRID_STEPS,
  buildSensitivityMatrix,
  type Plan,
} from './plan';

/**
 * 5x5 sensitivity heatmap evaluating `simulateWhatIfScenario` across
 * Frontier-to-Economy Shift % x Cache Hit Target %. Clicking any cell sets the sliders directly.
 */
export function SensitivityMatrixCard({
  baseline,
  plan,
  span = 12,
  onPickCombo,
}: {
  baseline: WhatIfBaseline;
  plan: Plan;
  span?: 7 | 12;
  onPickCombo: (shiftPct: number, cachePct: number) => void;
}) {
  const [clickedRowKey, setClickedRowKey] = useState<string | null>(null);

  const { cells: rawCells, best, maxSavingsUsd } = useMemo(
    () => buildSensitivityMatrix(baseline, plan),
    [baseline, plan],
  );

  const rows = useMemo(
    () =>
      SHIFT_GRID_STEPS.map((shift) => ({
        key: String(shift),
        label: `${shift}% shift`,
      })),
    [],
  );

  const cols = useMemo(
    () =>
      CACHE_GRID_STEPS.map((cache) => ({
        key: String(cache),
        label: `${cache}%`,
      })),
    [],
  );

  const cells = useMemo(
    () =>
      rawCells.map((entry) => ({
        rowKey: String(entry.shiftPct),
        colKey: String(entry.cachePct),
        value: entry.result.monthlySavingsUsd,
        display: formatMoneyShort(entry.result.monthlySavingsUsd),
        meta: [
          { label: 'Projected bill', value: `${formatMoney(entry.result.simulatedMonthlyUsd)} / mo` },
          { label: 'Reduction', value: `${entry.result.savingsPct.toFixed(1)}%` },
          { label: '12-month savings', value: formatMoney(entry.result.annualizedSavingsUsd) },
          ...(entry.shiftPct > MAX_SLIDER_SHIFT_PCT
            ? [{ label: 'Modeled shift', value: `${MAX_SLIDER_SHIFT_PCT}% (policy max)` }]
            : []),
        ],
      })),
    [rawCells],
  );

  const selectedCell = useMemo(() => {
    const colKey = CACHE_GRID_STEPS.find((c) => c === plan.cachePct);
    if (colKey === undefined) return null;
    if (clickedRowKey === '100' && plan.shiftPct === MAX_SLIDER_SHIFT_PCT) {
      return { rowKey: '100', colKey: String(colKey) };
    }
    const rowKey = SHIFT_GRID_STEPS.find((s) => s === plan.shiftPct);
    if (rowKey === undefined) return null;
    return { rowKey: String(rowKey), colKey: String(colKey) };
  }, [plan.shiftPct, plan.cachePct, clickedRowKey]);

  const holdContext = [
    plan.reasoningPct > 0 ? `reasoning −${plan.reasoningPct}%` : 'reasoning 0%',
    plan.capOn ? `cap ${formatMoney(plan.capUsd)}/person` : 'no per-person cap',
  ].join(' · ');

  const findingText =
    best && best.result.monthlySavingsUsd > 0
      ? `Peak combo saves **${formatMoney(best.result.monthlySavingsUsd)} / mo** (${best.result.savingsPct.toFixed(1)}%). Click any cell to apply.`
      : 'Click any Shift × Cache combination to apply it directly to the sliders.';

  return (
    <Card
      span={span}
      wide
      icon={Grid2x2}
      tone="blue"
      title="2D sensitivity matrix"
      finding={findingText}
      info="Evaluates projected monthly savings across every combination of Frontier-to-Economy model shift % (rows) and Prompt Cache hit target % (columns), holding your current target model, reasoning cut, and per-person cap steady. Note: the simulator caps model shift at 80%."
      action={
        <Chip tone="blue" className="font-mono-tabular">
          {plan.shiftPct}% shift · {plan.cachePct}% cache
        </Chip>
      }
      testId="savings-sensitivity-matrix"
    >
      <MatrixHeatmap
        label="Projected monthly savings by frontier shift percentage and cache hit target percentage"
        rows={rows}
        cols={cols}
        cells={cells}
        tone="cobalt"
        format={formatMoney}
        cellFormat={formatMoneyShort}
        valueLabel="Monthly savings"
        maxValue={maxSavingsUsd > 0 ? maxSavingsUsd : undefined}
        selected={selectedCell}
        onSelect={(rowKey, colKey) => {
          setClickedRowKey(rowKey);
          const nextShift = Math.min(MAX_SLIDER_SHIFT_PCT, Number(rowKey));
          const nextCache = Number(colKey);
          onPickCombo(nextShift, nextCache);
        }}
        header={
          <p className="text-caption text-mid">
            Rows: <strong className="font-medium text-ink">Frontier-to-Economy shift %</strong> · Columns:{' '}
            <strong className="font-medium text-ink">Cache hit target %</strong> ({holdContext})
          </p>
        }
      />
    </Card>
  );
}
