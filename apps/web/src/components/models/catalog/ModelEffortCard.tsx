import { useMemo, useState } from 'react';
import { formatMs } from '@agy/shared';
import { Compass } from 'lucide-react';
import { getModelEfforts, type ModelEffortRow, type ModelEffortsResponse } from '../../../api/deepDive';
import { formatTokenCount } from '../../costs/costsUtils';
import { Loaded } from '../../finops/parts';
import { useRequest } from '../../finops/useRequest';
import { Card } from '../../ui/Card';
import { EmptyArt } from '../../ui/EmptyArt';
import { Segmented } from '../../ui/KpiTabs';
import { SeriesPathChart, formatCount, type PathSeries } from '../../viz';
import { frontierOf } from '../../viz/SeriesPathChart';
import { MOST_LINES, lineColor, ratioText, shownOf, smallMoney } from '../../viz/pathLines';

type Measure = 'cost' | 'tokens';

const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_NAMES: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};
/** One or two requests say nothing about a model. */
export const FEWEST_REQUESTS = 5;
/** Fewer than this can be drawn, but not named the fastest or the cheapest. */
export const ENOUGH_REQUESTS = 50;
const HARDER_WORK = 'Harder work often runs at higher effort, so the level is not the only reason.';

interface EffortModel {
  id: string;
  label: string;
  requests: number;
  totalUsd: number;
  steps: ModelEffortRow[];
}

/** Models by spend. A model with recorded effort shows those levels in order, any other model is one dot. */
export function effortModels(rows: readonly ModelEffortRow[], names?: ReadonlyMap<string, string>): EffortModel[] {
  const byModel = new Map<string, ModelEffortRow[]>();
  for (const r of rows) {
    if (r.requestCount < FEWEST_REQUESTS || r.typicalMs <= 0) continue;
    byModel.set(r.modelId, [...(byModel.get(r.modelId) ?? []), r]);
  }
  return [...byModel]
    .map(([id, own]) => {
      const known = own
        .filter((r) => r.effort !== null && EFFORTS.includes(r.effort))
        .sort((a, b) => EFFORTS.indexOf(a.effort!) - EFFORTS.indexOf(b.effort!));
      const unknown = own.filter((r) => !known.includes(r)).sort((a, b) => b.requestCount - a.requestCount);
      return {
        id,
        label: names?.get(id) ?? own[0].displayName,
        requests: own.reduce((n, r) => n + r.requestCount, 0),
        totalUsd: own.reduce((n, r) => n + r.requestCount * r.avgCostUsd, 0),
        steps: known.length > 0 ? known : unknown.slice(0, 1),
      };
    })
    .sort((a, b) => b.totalUsd - a.totalUsd || b.requests - a.requests);
}

export function describeEfforts(all: readonly EffortModel[]): string | null {
  if (all.length === 0) return null;
  const models = all
    .map((m) => ({ ...m, steps: m.steps.filter((r) => r.requestCount >= ENOUGH_REQUESTS) }))
    .filter((m) => m.steps.length > 0);
  if (models.length === 0) return 'Too few requests to compare models yet. Read this as a first look.';
  const [busiest] = models.filter((m) => m.steps.length > 1).sort((a, b) => b.requests - a.requests);
  if (busiest) {
    const low = busiest.steps[0];
    const high = busiest.steps[busiest.steps.length - 1];
    return `**${busiest.label}** on ${EFFORT_NAMES[high.effort!]} has **${ratioText(high.avgCostUsd, low.avgCostUsd, 'cost')}** and **${ratioText(high.typicalMs, low.typicalMs, 'response time')}** compared with ${EFFORT_NAMES[low.effort!]}. ${HARDER_WORK}`;
  }
  const at = (m: EffortModel) => m.steps[0];
  const fast = models.reduce((a, b) => (at(b).typicalMs < at(a).typicalMs ? b : a));
  const cheap = models.reduce((a, b) => (at(b).avgCostUsd < at(a).avgCostUsd ? b : a));
  const name = (m: EffortModel) => `**${m.label}**${at(m).effort ? ` on ${EFFORT_NAMES[at(m).effort!] ?? at(m).effort}` : ''}`;
  const some = all.some((m) => m.steps.some((r) => r.requestCount < ENOUGH_REQUESTS));
  const among = some ? `Counting only dots with ${ENOUGH_REQUESTS} or more requests: ` : '';
  if (models.length === 1) {
    return `${name(fast)} typically answers in **${formatMs(at(fast).typicalMs)}** for **${smallMoney(at(fast).avgCostUsd)}** a request.`;
  }
  return fast === cheap
    ? `${among}${name(fast)} is both the fastest, at **${formatMs(at(fast).typicalMs)}**, and the cheapest, at **${smallMoney(at(fast).avgCostUsd)}** a request.`
    : `${among}${name(fast)} answers fastest, in **${formatMs(at(fast).typicalMs)}**. ${name(cheap)} is cheapest, at **${smallMoney(at(cheap).avgCostUsd)}** a request.`;
}

/**
 * Selects up to `MOST_LINES` models to draw (or more if the frontier alone exceeds `MOST_LINES`):
 * computes the non-dominated frontier across ALL models first so cheaper, faster models are never
 * dropped before drawing, then fills remaining slots by highest spend while preserving spend order.
 */
export function selectEffortModels(models: readonly EffortModel[], measure: Measure): EffortModel[] {
  if (models.length <= MOST_LINES) return [...models];
  const allPoints = models.flatMap((m) =>
    m.steps.map((r) => {
      const rawX = measure === 'cost' ? r.avgCostUsd : r.avgTokens;
      return {
        modelId: m.id,
        x: Number.isFinite(rawX) ? rawX : 0,
        y: Number.isFinite(r.typicalMs) ? r.typicalMs : 0,
      };
    }),
  );
  const frontierIds = new Set(
    frontierOf(allPoints, { x: 'lower', y: 'lower' }).map((point) => point.modelId),
  );
  const remaining = Math.max(0, MOST_LINES - frontierIds.size);
  const chosenIds = new Set(frontierIds);
  let added = 0;
  for (const m of models) {
    if (added >= remaining) break;
    if (!chosenIds.has(m.id)) {
      chosenIds.add(m.id);
      added += 1;
    }
  }
  return models.filter((m) => chosenIds.has(m.id));
}

export function effortPaths(models: readonly EffortModel[], measure: Measure): PathSeries[] {
  return selectEffortModels(models, measure).map((m, i) => ({
    id: m.id,
    label: m.label,
    color: lineColor(i),
    points: m.steps.map((r) => ({
      id: r.effort ?? 'any',
      label: r.effort ? (EFFORT_NAMES[r.effort] ?? '') : '',
      x: measure === 'cost' ? r.avgCostUsd : r.avgTokens,
      y: r.typicalMs,
      detail: [
        measure === 'cost'
          ? { label: 'Tokens per request', value: formatTokenCount(r.avgTokens) }
          : { label: 'Cost per request', value: smallMoney(r.avgCostUsd) },
        { label: 'Requests', value: formatCount(r.requestCount) },
      ],
    })),
  }));
}

/** What a request costs and how long it takes, for each model at each effort level. */
export function ModelEffortCard({
  query,
  requestKey,
  names,
  scopeCaption,
  initialData,
  span = 6,
}: {
  query: Parameters<typeof getModelEfforts>[0];
  /** Null while the scope is not known yet. */
  requestKey: string | null;
  names?: ReadonlyMap<string, string>;
  scopeCaption: string;
  initialData?: ModelEffortsResponse;
  span?: 6 | 7 | 12;
}) {
  const [measure, setMeasure] = useState<Measure>('cost');
  const live = useRequest(initialData ? null : requestKey, (signal) => getModelEfforts(query, { signal }));
  const request = initialData ? { ...live, data: initialData } : live;
  const models = useMemo(() => effortModels(request.data?.rows ?? [], names), [request.data, names]);
  const drawn = useMemo(() => selectEffortModels(models, measure), [models, measure]);
  const series = useMemo(() => effortPaths(models, measure), [models, measure]);
  const levels = drawn.some((m) => m.steps.length > 1);
  const dots = series.reduce((n, s) => n + s.points.length, 0);
  const enough = models.some((m) => m.steps.some((r) => r.requestCount >= ENOUGH_REQUESTS));
  const topBySpendIds = useMemo(() => new Set(models.slice(0, MOST_LINES).map((m) => m.id)), [models]);
  const swappedInFrontier = drawn.some((m) => !topBySpendIds.has(m.id));
  const cut =
    models.length > series.length
      ? swappedInFrontier
        ? `Showing ${series.length} of ${models.length.toLocaleString('en-US')} models: best trade-offs plus highest spend.`
        : shownOf(series.length, models.length, 'models')
      : '';
  return (
    <Card
      span={span}
      wide
      icon={Compass}
      title={levels ? 'Cost and speed at each effort level' : 'Cost and speed by model'}
      finding={request.data ? describeEfforts(models) : null}
      info={`Answered requests for ${scopeCaption}. Down and to the left is better. This shows what requests cost, not which level is best. Groups under ${FEWEST_REQUESTS} requests are left out, and so are requests without a recorded effort when a model has some with one.${cut ? ` ${cut}` : ''}`}
      testId="model-effort-card"
      action={
        <Segmented
          label="Compare response time with"
          testId="model-effort-measure"
          value={measure}
          onChange={setMeasure}
          options={[
            { id: 'cost', label: 'Cost' },
            { id: 'tokens', label: 'Tokens' },
          ]}
        />
      }
    >
      <Loaded request={request} what="Cost and speed" height={340}>
        {() =>
          series.length === 0 ? (
            <EmptyArt
              size="sm"
              title="Not enough requests to compare yet"
              detail={`A model appears here after ${FEWEST_REQUESTS} answered requests in this period.`}
            />
          ) : (
            <>
              <SeriesPathChart
                label={`Typical response time and ${measure === 'cost' ? 'cost' : 'tokens'} per request, by model`}
                testId="model-effort-chart"
                height={420}
                series={series}
                xLabel={measure === 'cost' ? 'Average cost per request' : 'Average tokens per request'}
                xFormat={measure === 'cost' ? smallMoney : formatTokenCount}
                xScale="log"
                yLabel="Typical response time"
                yKind="value"
                yFormat={(v) => formatMs(v)}
                frontier={
                  dots > 1 && enough
                    ? {
                        x: 'lower',
                        y: 'lower',
                        label: measure === 'cost'
                            ? 'Best trade-offs: nothing else is both faster and cheaper'
                            : 'Best trade-offs: nothing else is faster on fewer tokens',
                      }
                    : undefined
                }
                seriesHead="Model"
                pointHead="Effort"
              />
              {cut ? <p className="mt-2 text-small text-muted">{cut}</p> : null}
            </>
          )
        }
      </Loaded>
    </Card>
  );
}
