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
    expect(describeActiveDays(days)).toBe('Typical weekday: **440 active users** (110 on weekends).');
    expect(describeActiveDays([{ date: '2026-12-04', activeUsers: 1 }])).toBeNull();
  });

  it('describes how far use has spread', () => {
    expect(describeSpread(84, 100)).toBe('**84%** of provisioned users were active in the last 7 days.');
    expect(describeSpread(0, 0)).toBeNull();
    expect(describeConcentration(1185, 88.6)).toBe('The **top 10% of users** account for **89%** of total spend.');
    expect(describeConcentration(1, 100)).toBeNull();
    expect(describeDepth({ regular: 10, occasional: 30, notActive: 0 })).toBe('**25%** of users are regular users.');
    expect(describeDepth({ regular: 0, occasional: 1, notActive: 0 })).toBeNull();
  });

  it('compares units, and names one that has not started', () => {
    const unit = (name: string, activeUsers: number, usdPerActiveUser: number) => ({ name, activeUsers, usdPerActiveUser, people: 10 });
    expect(describeScopes([unit('A', 5, 18), unit('B', 5, 9)])).toBe('Spend per active user varies by **2×** across groups.');
    expect(describeScopes([unit('A', 5, 18), unit('B', 0, 0)])).toBe('**B** has no active usage yet.');
    expect(describeScopes([unit('A', 0, 0)])).toBeNull();
    expect(describeScopes([])).toBeNull();
  });

  it('describes requests, tools, servers and apps', () => {
    expect(describeAdoptionOutcomes(95, 5)).toBe('**95%** of requests completed successfully.');
    expect(describeAdoptionOutcomes(0, 0)).toBeNull();
    expect(describeToolCalls(3448, 93.2)).toBe('**3,448** tool calls (93% success rate).');
    expect(describeToolCalls(0, 100)).toBeNull();
    expect(
      describeMostFailingTool([
        { toolName: 'rare', invocations: 2, errorRatePct: 50 },
        { toolName: 'create_issue', invocations: 480, errorRatePct: 8 },
      ]),
    ).toBe('**create_issue** has the highest failure rate at **8%**.');
    expect(describeMostFailingTool([])).toBeNull();
    expect(describeMcpServers([{ mcpServer: 'github', invocations: 3, shareOfMcpPct: 100 }])).toBe('Only **github** is active.');
    expect(describeMcpServers([])).toBeNull();
    expect(describeClients([{ label: 'VS Code', people: 1 }])).toBe('All active users (**1 user**) use **VS Code**.');
    expect(describeClients([{ label: 'VS Code', people: 42 }, { label: 'JetBrains', people: 12 }])).toBe(
      '**VS Code** is the most used client (42 active users).',
    );
    expect(describeClients([])).toBeNull();
  });
});
