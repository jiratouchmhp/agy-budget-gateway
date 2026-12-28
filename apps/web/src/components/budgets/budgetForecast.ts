import { useEffect, useMemo, useState } from 'react';
import {
  willGoOver,
  type BusinessUnitNode,
  type CapForecast,
  type HomeSummaryResponse,
  type OrgNode,
  type SeriesResponse,
  type TeamNode,
} from '@agy/shared';
import { getHomeSummary } from '../../api/home';
import { getSeries } from '../../api/series';
import { formatDisplayCurrency } from '../../utils/format';
import type { Tone } from '../ui/tones';

/** What is known about one budget this month: spend per day and what is expected of it. */
export interface Forecast {
  values: number[];
  projectedEndUsd: number | null;
  cheaperFrom: string | null;
  stopsOn: string | null;
}

export interface BudgetForecasts {
  days: string[];
  timezone: string;
  generatedAt: string;
  byScope: ReadonlyMap<string, Forecast>;
}

export type BudgetKind = CapForecast['kind'];
export type BudgetNode = OrgNode | BusinessUnitNode | TeamNode;

export const scopeKey = (kind: BudgetKind, id: string) => `${kind}:${id}`;

const addUp = (lists: ReadonlyArray<readonly number[]>, length: number) =>
  Array.from({ length }, (_, i) => lists.reduce((sum, list) => sum + (list[i] ?? 0), 0));

function fromSeries(series: SeriesResponse, summary: HomeSummaryResponse | null): BudgetForecasts {
  const byScope = new Map<string, Forecast>();
  const rows = series.spendByChild ?? [];
  for (const r of rows) byScope.set(scopeKey(r.scopeType === 'bu' ? 'unit' : 'team', r.scopeId), r);

  // The breakdown gives what is inside a budget. The budget itself comes from the summary Home uses, so both pages agree.
  if (summary && summary.scope.scopeType !== 'user') {
    const { scopeType, scopeId, enforcementMode } = summary.scope;
    const kind: BudgetKind = scopeType === 'bu' ? 'unit' : scopeType;
    const f = summary.forecast;
    const known = f.daysElapsed > 2 && f.historyDaysWithSpend >= 2;
    const acts = known && enforcementMode !== 'shadow';
    const inside = rows.filter((r) => (scopeType === 'org' ? r.scopeType === 'bu' : r.scopeType === 'team' && r.parentId === scopeId));
    if (!byScope.has(scopeKey(kind, scopeId))) {
      byScope.set(scopeKey(kind, scopeId), {
        values: addUp(inside.map((r) => r.values), series.days.length),
        projectedEndUsd: known ? f.projectedEndUsd : null,
        cheaperFrom: acts ? f.projectedDowngradeDate : null,
        stopsOn: acts ? f.projectedCapDate : null,
      });
    }
  }
  return { days: series.days, timezone: series.timezone, generatedAt: series.generatedAt, byScope };
}

/** Loads spend per day and the likely month end of every unit and team, in one request, and of the whole in another. */
export function useBudgetForecasts(ready: boolean, version: number) {
  const [data, setData] = useState<{ series: SeriesResponse; summary: HomeSummaryResponse | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    const { signal } = controller;
    setError(null);
    Promise.all([getSeries(['spend_by_child'], { range: 'mtd' }, signal), getHomeSummary({}, signal).catch(() => null)])
      .then(([series, summary]) => {
        if (!signal.aborted) setData({ series, summary });
      })
      .catch((err: unknown) => {
        if (!signal.aborted) setError(err instanceof Error ? err.message : 'Try again in a moment.');
      });
    return () => controller.abort();
  }, [ready, version, tries]);

  const forecasts = useMemo(() => (data ? fromSeries(data.series, data.summary) : null), [data]);
  return { forecasts, error, retry: () => setTries((n) => n + 1) };
}

export function nodeId(kind: BudgetKind, node: BudgetNode): string {
  if (kind === 'org') return (node as OrgNode).orgId;
  if (kind === 'unit') return (node as BusinessUnitNode).buId;
  return (node as TeamNode).teamId;
}

/** A unit, team or the organization together with its forecast. */
export function toCap(kind: BudgetKind, node: BudgetNode, forecasts: BudgetForecasts | null): CapForecast {
  const f = forecasts?.byScope.get(scopeKey(kind, nodeId(kind, node)));
  // Test runs count toward the budget but are left out of the daily figures the forecast is made from.
  const elsewhereUsd = f ? Math.max(0, node.monthlySpendUsd - f.values.reduce((sum, v) => sum + v, 0)) : 0;
  return {
    name: node.name,
    kind,
    status: node.status,
    capUsd: node.policy.monthlyUncapped ? null : node.effectiveLimitUsd,
    usedUsd: node.monthlySpendUsd,
    projectedEndUsd: f && f.projectedEndUsd !== null ? f.projectedEndUsd + elsewhereUsd : null,
    cheaperFrom: f?.cheaperFrom ?? null,
    stopsOn: f?.stopsOn ?? null,
  };
}

/** "Dec 28" from "2026-12-28". */
export function shortDay(day: string): string {
  return new Date(`${day.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

export interface CapStatus {
  tone: Tone;
  mark: 'stop' | 'clock' | 'cheaper' | 'check' | 'none';
  label: string;
  title?: string;
}

/** One status for a budget: what has happened, or else what comes first. */
export function capStatus(cap: CapForecast, node: BudgetNode, known: boolean): CapStatus {
  if (!node.active) return { tone: 'plain', mark: 'none', label: 'Archived' };
  if (cap.capUsd === null) return { tone: 'plain', mark: 'none', label: 'Uncapped' };
  if (cap.capUsd <= 0) return { tone: 'bad', mark: 'stop', label: 'Paused', title: `The cap is ${formatDisplayCurrency(0, { decimals: 0 })}, so new requests are blocked` };
  const monitorOnly = node.policy.enforcementMode === 'shadow';
  if (monitorOnly) {
    return willGoOver(cap)
      ? { tone: 'warn', mark: 'none', label: 'Over (monitor only)', title: 'Monitor-only mode: threshold breaches are logged without downgrading or blocking requests' }
      : { tone: 'plain', mark: 'none', label: 'Monitor only', title: 'Monitor-only mode: threshold breaches are logged without downgrading or blocking requests' };
  }
  if (cap.status === 'blocked') return { tone: 'bad', mark: 'stop', label: 'Limit reached' };
  if (cap.stopsOn) {
    const title = cap.status === 'downgraded' ? 'Currently on economy fallback' : cap.cheaperFrom ? `Downgrades ${shortDay(cap.cheaperFrom)}` : undefined;
    return { tone: 'bad', mark: 'clock', label: `Exhausts ${shortDay(cap.stopsOn)}`, title };
  }
  if (cap.status === 'downgraded') return { tone: 'hot', mark: 'cheaper', label: 'Downgraded' };
  if (cap.cheaperFrom) return { tone: 'warn', mark: 'cheaper', label: `Downgrade ${shortDay(cap.cheaperFrom)}` };
  if (cap.status === 'alert') return { tone: 'warn', mark: 'none', label: `Near limit (${node.policy.alertPct1}%+)` };
  if (cap.usedUsd <= 0) return { tone: 'plain', mark: 'none', label: 'No spend' };
  return known ? { tone: 'good', mark: 'check', label: 'On track' } : { tone: 'good', mark: 'check', label: 'Within cap' };
}
