import { describe, expect, it } from 'vitest';
import {
  describeActiveDays,
  describeClients,
  describeConcentration,
  describeDepth,
  describeMcpServers,
  describeAdoptionOutcomes,
  describeScopes,
  describeSpread,
  describeToolCalls,
  describeMostFailingTool,
  normalWeekday,
  weekendIndexes,
} from '@agy/shared';

// 4 December 2026 is a Friday.
const days = [400, 120, 100, 440, 450].map((activeUsers, i) => ({ date: `2026-12-0${i + 4}`, activeUsers }));

describe('adoption findings', () => {
  it('tells weekdays from weekends', () => {
    expect(weekendIndexes(days.map((d) => d.date))).toEqual([1, 2]);
    expect(normalWeekday(days)).toBe(440);
    expect(normalWeekday([])).toBeNull();
    expect(normalWeekday([{ date: '2026-12-07', activeUsers: 0 }, { date: '2026-12-08', activeUsers: 0 }, { date: '2026-12-09', activeUsers: 1 }])).toBeNull();
    expect(describeActiveDays(days)).toBe('About **440 people** on a weekday and 110 at the weekend.');
    expect(describeActiveDays([{ date: '2026-12-04', activeUsers: 1 }])).toBeNull();
  });

  it('describes how far use has spread', () => {
    expect(describeSpread(84, 100)).toBe('**84%** used it in the last 7 days.');
    expect(describeSpread(0, 0)).toBeNull();
    expect(describeConcentration(1185, 88.6)).toBe('**1 in 10 people** makes **89%** of it.');
    expect(describeConcentration(1, 100)).toBeNull();
    expect(describeDepth({ regular: 10, occasional: 30, notActive: 0 })).toBe('**25%** use it a lot.');
    expect(describeDepth({ regular: 0, occasional: 1, notActive: 0 })).toBeNull();
  });

  it('compares units, and names one that has not started', () => {
    const unit = (name: string, activeUsers: number, usdPerActiveUser: number) => ({ name, activeUsers, usdPerActiveUser, people: 10 });
    expect(describeScopes([unit('A', 5, 18), unit('B', 5, 9)])).toBe('Spend per person differs by **2 times**.');
    expect(describeScopes([unit('A', 5, 18), unit('B', 0, 0)])).toBe('**B** has not started yet.');
    expect(describeScopes([unit('A', 0, 0)])).toBeNull();
    expect(describeScopes([])).toBeNull();
  });

  it('describes requests, tools, servers and apps', () => {
    expect(describeAdoptionOutcomes(95, 5)).toBe('**95%** of requests got an answer.');
    expect(describeAdoptionOutcomes(0, 0)).toBeNull();
    expect(describeToolCalls(3448, 93.2)).toBe('**3,448** tool calls, 93% succeeded.');
    expect(describeToolCalls(0, 100)).toBeNull();
    expect(
      describeMostFailingTool([
        { toolName: 'rare', invocations: 2, errorRatePct: 50 },
        { toolName: 'create_issue', invocations: 480, errorRatePct: 8 },
      ]),
    ).toBe('**create_issue** fails most often, at 8%.');
    expect(describeMostFailingTool([])).toBeNull();
    expect(describeMcpServers([{ mcpServer: 'github', invocations: 3, shareOfMcpPct: 100 }])).toBe('Only **github** is in use.');
    expect(describeMcpServers([])).toBeNull();
    expect(describeClients([{ label: 'VS Code', people: 1 }])).toBe('**VS Code** has the most people: 1 person.');
    expect(describeClients([])).toBeNull();
  });
});
