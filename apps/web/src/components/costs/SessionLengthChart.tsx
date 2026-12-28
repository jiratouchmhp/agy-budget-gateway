import { useMemo, useState } from 'react';
import type { SessionLengthsResponse } from '../../api/deepDive';
import { Loaded } from '../finops/parts';
import type { Request } from '../finops/useRequest';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { Finding } from '../ui/Card';
import { SeriesPathChart, formatCount, type PathSeries } from '../viz';
import { MOST_LINES, lineColor, shownOf, smallMoney } from '../viz/pathLines';
import { resolveModelDisplayName } from './costsUtils';

type Measure = 'session' | 'turn';

/** The average of one or two sessions is not an average. */
export const FEWEST_SESSIONS = 3;

interface LengthStep {
  bucket: number;
  label: string;
  sessions: number;
  turns: number;
  perSession: number;
  perTurn: number;
}

interface LengthModel {
  id: string;
  label: string;
  totalUsd: number;
  steps: LengthStep[];
}

const turnsText = (label: string) => (label.endsWith('turn') ? label : `${label} turns`);

/** Models by spend, each with its session lengths from short to long. */
export function lengthModels(data: SessionLengthsResponse, names?: ReadonlyMap<string, string>): LengthModel[] {
  const byModel = new Map<string, LengthModel>();
  for (const r of [...data.rows].sort((a, b) => a.bucket - b.bucket)) {
    const model = byModel.get(r.modelId) ?? {
      id: r.modelId,
      label: names ? resolveModelDisplayName(r.modelId, names) : r.displayName,
      totalUsd: 0,
      steps: [],
    };
    model.totalUsd += r.totalUsd;
    if (r.sessions >= FEWEST_SESSIONS && r.totalTurns > 0) {
      model.steps.push({
        bucket: r.bucket,
        label: turnsText(data.buckets[r.bucket] ?? ''),
        sessions: r.sessions,
        turns: r.totalTurns / r.sessions,
        perSession: r.totalUsd / r.sessions,
        perTurn: r.totalUsd / r.totalTurns,
      });
    }
    byModel.set(r.modelId, model);
  }
  return [...byModel.values()].filter((m) => m.steps.length > 0).sort((a, b) => b.totalUsd - a.totalUsd);
}

export function describeLengths(models: readonly LengthModel[], measure: Measure): string | null {
  const model = models.find((m) => m.steps.length > 1) ?? models[0];
  if (!model) return null;
  const short = model.steps[0];
  const long = model.steps[model.steps.length - 1];
  const value = (s: LengthStep) => smallMoney(measure === 'session' ? s.perSession : s.perTurn);
  if (short === long) {
    return `A ${measure} on **${model.label}** costs **${value(short)}** on average, in sessions of ${short.label}.`;
  }
  return measure === 'session'
    ? `On **${model.label}**, sessions of ${long.label.toLowerCase()} cost **${value(long)}** each, against **${value(short)}** for ${short.label}.`
    : `On **${model.label}**, a turn costs **${value(long)}** in sessions of ${long.label.toLowerCase()}, against **${value(short)}** in sessions of ${short.label}.`;
}

export function lengthPaths(models: readonly LengthModel[], measure: Measure): PathSeries[] {
  return models.slice(0, MOST_LINES).map((m, i) => ({
    id: m.id,
    label: m.label,
    color: lineColor(i),
    points: m.steps.map((s) => ({
      id: String(s.bucket),
      label: '',
      x: s.turns,
      y: measure === 'session' ? s.perSession : s.perTurn,
      detail: [
        { label: 'Session length', value: s.label },
        { label: 'Sessions', value: formatCount(s.sessions) },
        measure === 'session'
          ? { label: 'Cost per turn', value: smallMoney(s.perTurn) }
          : { label: 'Cost per session', value: smallMoney(s.perSession) },
      ],
    })),
  }));
}

/** How the cost of a session, or of one turn in it, grows with its length. */
export function SessionLengthChart({
  request,
  modelNames,
}: {
  request: Request<SessionLengthsResponse>;
  modelNames?: ReadonlyMap<string, string>;
}) {
  const [measure, setMeasure] = useState<Measure>('session');
  const models = useMemo(
    () => (request.data ? lengthModels(request.data, modelNames) : []),
    [request.data, modelNames],
  );
  const series = useMemo(() => lengthPaths(models, measure), [models, measure]);
  const cut = shownOf(series.length, models.length, 'models');
  return (
    <Loaded request={request} what="Session cost by length" height={360}>
      {() =>
        series.length === 0 ? (
          <EmptyArt
            size="sm"
            title="Not enough sessions to compare yet"
            detail={`A model appears here after ${FEWEST_SESSIONS} sessions of about the same length.`}
          />
        ) : (
          <>
            <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 text-small text-mid" data-testid="session-length-finding">
                <Finding text={describeLengths(models, measure) ?? ''} />
              </div>
              <Segmented
                label="Session cost measure"
                testId="session-length-measure"
                value={measure}
                onChange={setMeasure}
                options={[
                  { id: 'session', label: 'Per session' },
                  { id: 'turn', label: 'Per turn' },
                ]}
              />
            </div>
            <SeriesPathChart
              label={`Average cost per ${measure} by session length and model`}
              testId="session-length-chart"
              height={330}
              series={series}
              xLabel="Turns in the session"
              xFormat={(v) => (v < 10 ? String(Number(v.toFixed(1))) : formatCount(v))}
              xScale="log"
              xTicks={[1, 2, 5, 10, 20, 50, 100, 200, 500, 1000]}
              yLabel={`Average cost per ${measure}`}
              yKind="value"
              yScale="log"
              yFormat={smallMoney}
              seriesHead="Model"
            />
            {cut ? <p className="mt-2 text-small text-muted">{cut}</p> : null}
          </>
        )
      }
    </Loaded>
  );
}
