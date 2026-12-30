import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ModelEffortRow, MonthPaceResponse, SessionLengthsResponse, TeamMonthsResponse } from '../api/deepDive';

vi.mock('../router', () => ({ Link: ({ children }: { children?: unknown }) => createElement('a', null, children as never) }));

import { MonthPaceCard, describePace, pacePaths } from '../components/budgets/MonthPaceCard';
import { SessionLengthChart, describeLengths, lengthModels, lengthPaths } from '../components/costs/SessionLengthChart';
import { ModelEffortCard, describeEfforts, effortModels, effortPaths } from '../components/models/catalog/ModelEffortCard';
import { TeamMonthsCard, describeTeamMonths, monthTeams, teamMonthPaths } from '../components/organization/TeamMonthsCard';
import { ModelShiftCard, describeShift, shiftModels, shiftPaths, type EfficiencyWithPrevious } from '../components/savings/ModelShiftCard';
import { ratioText, shownOf, smallMoney } from '../components/viz/pathLines';

const html = (el: ReactElement) => renderToStaticMarkup(el);
const clean = (text: string) => expect(text).not.toMatch(/NaN|Infinity|undefined/);

const effort = (modelId: string, level: string | null, cost: number, ms: number, requests = 50): ModelEffortRow => ({
  modelId,
  displayName: modelId.toUpperCase(),
  effort: level,
  requestCount: requests,
  avgCostUsd: cost,
  avgTokens: cost * 1e6,
  typicalMs: ms,
});

describe('models: cost and speed at each effort level', () => {
  it('orders the levels and leaves out requests without one', () => {
    const models = effortModels([
      effort('a', 'high', 0.04, 8000),
      effort('a', null, 0.5, 90),
      effort('a', 'low', 0.01, 2000),
      effort('a', 'medium', 0.02, 4000),
    ]);
    expect(effortPaths(models, 'cost')[0].points.map((p) => p.label)).toEqual(['Low', 'Medium', 'High']);
    expect(describeEfforts(models)).toBe('**A** on High has **4× the cost** and **4× the response time** compared with Low. Harder work often runs at higher effort, so the level is not the only reason.');
    expect(effortPaths(models, 'tokens')[0].points[0].x).toBe(10_000);
  });

  it('shows one dot per model before effort is recorded', () => {
    const models = effortModels([effort('a', null, 0.04, 2000), effort('b', null, 0.01, 6000), effort('c', null, 0.01, 1, 4)]);
    expect(effortPaths(models, 'cost').map((s) => [s.id, s.points.length, s.points[0].label])).toEqual([['a', 1, ''], ['b', 1, '']]);
    expect(describeEfforts(models)).toContain('**A** answers fastest');
    const out = html(createElement(ModelEffortCard, { query: {}, requestKey: null, scopeCaption: 'Acme', initialData: { rows: [] } }));
    expect(out).toContain('Not enough requests to compare yet');
  });

  it('names nothing fastest or cheapest from a few requests', () => {
    const lucky = effortModels([effort('a', null, 0.01, 1000, 5), effort('b', null, 0.011, 1100, 9000), effort('c', null, 0.02, 2000, 60)]);
    expect(describeEfforts(lucky)).toBe(
      'Counting only dots with 50 or more requests: **B** is both the fastest, at **1.1 s**, and the cheapest, at **$0.011** a request.',
    );
    const few = effortModels([effort('a', 'low', 0.01, 1000, 5), effort('a', 'max', 0.09, 9000, 5)]);
    expect(describeEfforts(few)).toBe('Too few requests to compare models yet. Read this as a first look.');
    const one = effortModels([effort('a', 'low', 0.01, 1000, 5), effort('a', 'max', 0.09, 9000, 80)]);
    expect(describeEfforts(one)).toMatch(/^\*\*A\*\* on Max typically answers/);
    expect(describeEfforts([])).toBeNull();
  });

  it('draws at most 8 models and says so', () => {
    const rows = Array.from({ length: 21 }, (_, i) => effort(`m${i}`, null, 0.01 * (i + 1), 1000 + i));
    const out = html(createElement(ModelEffortCard, { query: {}, requestKey: null, scopeCaption: 'Acme', initialData: { rows } }));
    expect(out).toContain('Showing 8 of 21 models: best trade-offs plus highest spend.');
    expect(out).toContain('nothing else is both faster and cheaper');
    clean(out);
  });
});

describe('costs: session length', () => {
  const data: SessionLengthsResponse = {
    buckets: ['1 turn', '2 to 5', '6 to 10'],
    rows: [
      { modelId: 'a', displayName: 'A', bucket: 2, sessions: 4, totalTurns: 32, totalUsd: 8 },
      { modelId: 'a', displayName: 'A', bucket: 0, sessions: 10, totalTurns: 10, totalUsd: 1 },
      { modelId: 'a', displayName: 'A', bucket: 1, sessions: 2, totalTurns: 6, totalUsd: 1 },
    ],
  };

  it('uses averages, and leaves out lengths with fewer than three sessions', () => {
    const models = lengthModels(data);
    expect(lengthPaths(models, 'session')[0].points.map((p) => [p.x, p.y])).toEqual([[1, 0.1], [8, 2]]);
    expect(lengthPaths(models, 'turn')[0].points.map((p) => p.y)).toEqual([0.1, 0.25]);
    expect(describeLengths(models, 'session')).toBe('On **A**, sessions of 6 to 10 turns cost **$2** each, against **$0.10** for 1 turn.');
  });

  it('has an empty state', () => {
    const request = { data: { buckets: [], rows: [] }, loading: false, error: null, reload: () => {} };
    expect(html(createElement(SessionLengthChart, { request }))).toContain('Not enough sessions to compare yet');
  });
});

describe('savings: model shares before and now', () => {
  const now = (modelId: string, requests: number, spend: number) => ({
    modelId,
    displayName: modelId.toUpperCase(),
    requestCount: 10,
    requestSharePct: requests,
    spendSharePct: spend,
    totalUsd: spend,
    effectiveUsdPer1mTokens: 2,
    cacheHitRatePct: 50,
    thinkingCostSharePct: 10,
  });
  const before = (modelId: string, requests: number, spend: number) => ({
    modelId, displayName: modelId.toUpperCase(), requestCount: 5, totalUsd: spend, requestSharePct: requests, spendSharePct: spend,
  });
  const efficiency = {
    modelEfficiency: [now('a', 30, 70), now('new', 70, 30)],
    previousModelShares: [before('a', 20, 40), before('gone', 80, 60)],
    previousPeriod: { from: '2026-11-01', to: '2026-11-28' },
  } as unknown as EfficiencyWithPrevious;

  it('starts new models at now and takes dropped models to zero', () => {
    const models = shiftModels(efficiency);
    const points = Object.fromEntries(shiftPaths(models, 'Nov').map((s) => [s.id, s.points.map((p) => [p.x, p.y])]));
    expect(points).toEqual({ a: [[20, 40], [30, 70]], new: [[70, 30]], gone: [[80, 60], [0, 0]] });
    expect(describeShift(models)).toBe('**GONE** went from **60%** to **0%** of spend, and from **80%** to **0%** of requests.');
    clean(html(createElement(ModelShiftCard, { efficiency })));
  });

  it('still works when the server sends no period before', () => {
    const alone = { ...efficiency, previousModelShares: undefined, previousPeriod: undefined } as EfficiencyWithPrevious;
    expect(shiftPaths(shiftModels(alone), '').every((s) => s.points.length === 1)).toBe(true);
    expect(html(createElement(ModelShiftCard, { efficiency: alone }))).toContain('No requests in the period before');
  });
});

describe('units and teams: users and spend per user', () => {
  const data: TeamMonthsResponse = {
    level: 'team',
    months: ['2026-10', '2026-11', '2026-12'],
    total: 12,
    items: [
      {
        scopeId: 't1',
        scopeName: 'Platform',
        months: [
          { month: '2026-10', activeUsers: 4, totalUsd: 40 },
          { month: '2026-11', activeUsers: 8, totalUsd: 240 },
          { month: '2026-12', activeUsers: 9, totalUsd: 9 },
        ],
      },
      { scopeId: 't2', scopeName: 'New', months: [{ month: '2026-12', activeUsers: 1, totalUsd: 1 }] },
    ],
  };

  it('compares finished months only', () => {
    const { teams, running } = monthTeams(data);
    expect(running).toBe(false);
    expect(teamMonthPaths(teams).map((s) => s.points.map((p) => [p.label, p.x, p.y]))).toEqual([[['Oct', 0, 10], ['Nov', 1, 30]]]);
    expect(teamMonthPaths(teams, 'people').map((s) => s.points.map((p) => p.y))).toEqual([[4, 8]]);
    expect(describeTeamMonths(teams, running)).toBe(
      '**Platform** went from **4** to **8** active users between Oct and Nov. Spend per user went from **$10** to **$30**.',
    );
    clean(html(createElement(TeamMonthsCard, { initialData: data })));
  });

  it('uses the running month until one is finished, and says so', () => {
    const first = { ...data, items: [data.items[1]] };
    expect(monthTeams(first)).toMatchObject({ running: true, teams: [{ id: 't2' }] });
    expect(html(createElement(TeamMonthsCard, { initialData: first }))).toContain('this month so far. Lines appear after two finished months.');
    expect(html(createElement(TeamMonthsCard, { initialData: { ...data, items: [], total: 0 } }))).toContain('No team usage yet');
  });
});

describe('budgets: this month against earlier months', () => {
  const data: MonthPaceResponse = {
    currentMonth: '2026-12',
    months: [
      { month: '2026-11', startDate: '2026-11-01', days: 30, runningUsd: Array.from({ length: 30 }, (_, i) => (i + 1) * 10) },
      { month: '2026-12', startDate: '2026-12-01', days: 31, runningUsd: [15, 30, 45] },
    ],
  };

  it('compares up to yesterday, because today is not over', () => {
    expect(describePace(data.months, '2026-12')).toBe('**$45** so far. Up to yesterday: **$30**, **50% more** than the **$20** by that day in November.');
    const flat = (runningUsd: number[]) => describePace([{ ...data.months[0], runningUsd: [100, 200, 300] }, { ...data.months[1], runningUsd }], '2026-12');
    expect(flat([100, 104])).toBe('**$104** so far. Up to yesterday: **$100**, the same as by that day in November.');
    expect(flat([4])).toBe('**$4** so far. The month started today, so there is nothing to compare yet.');
    expect(describePace([data.months[1]], '2026-12')).toContain('no earlier month');
    expect(describePace([data.months[0]], '2026-12')).toBe('Nothing spent yet this month.');
    const [now, before] = pacePaths(data.months, '2026-12');
    expect([now.label, now.points.length, now.points[2].ring, before.points.some((p) => p.ring)]).toEqual(['December', 3, true, false]);
  });

  it('has an empty state', () => {
    const props = { scopeType: 'org' as const, scopeId: 'o' };
    clean(html(createElement(MonthPaceCard, { ...props, initialData: data })));
    expect(html(createElement(MonthPaceCard, { ...props, initialData: { ...data, months: [data.months[1]] } }))).not.toContain('month-pace-card');
    expect(html(createElement(MonthPaceCard, { ...props, initialData: { ...data, months: [] } }))).toContain('No spend in the last three months');
  });
});

describe('path helpers', () => {
  it('writes small amounts, ratios and cut lists', () => {
    expect([smallMoney(0.0042), smallMoney(0.042), smallMoney(4.2), smallMoney(0)]).toEqual(['$0.0042', '$0.042', '$4.20', '$0']);
    expect([ratioText(3, 1, 'cost'), ratioText(1.4, 1, 'cost'), ratioText(0.5, 1, 'cost'), ratioText(1, 0, 'cost')]).toEqual([
      '3× the cost', '40% more cost', '50% less cost', 'the same cost',
    ]);
    expect(shownOf(8, 8, 'teams')).toBe('');
  });
});
