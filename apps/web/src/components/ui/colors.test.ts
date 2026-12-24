import { describe, expect, it, vi } from 'vitest';
import { assignUnitColors, colorFor, getUnitColorVersion, SERIES_COLORS, subscribeUnitColors } from './colors';

describe('unit and team color assignment', () => {
  it('breaks createdAt ties deterministically by name and id, and notifies subscribers', () => {
    const listener = vi.fn();
    const unsub = subscribeUnitColors(listener);
    const before = getUnitColorVersion();

    const sameTime = '2026-12-23T15:43:29.214Z';
    const tree = {
      organizations: [
        {
          orgId: 'org-1',
          name: 'Acme',
          monthlyBudgetUsd: 10000,
          monthlySpendUsd: 0,
          createdAt: sameTime,
          businessUnits: [
            {
              buId: 'bu-b',
              name: 'Digital Banking Apps',
              monthlyBudgetUsd: 4000,
              monthlySpendUsd: 0,
              createdAt: sameTime,
              teams: [
                { teamId: 't-2', name: 'Web & Client', monthlyBudgetUsd: 1000, monthlySpendUsd: 0, createdAt: sameTime },
                { teamId: 't-1', name: 'Core Mobile', monthlyBudgetUsd: 1000, monthlySpendUsd: 0, createdAt: sameTime },
              ],
            },
            {
              buId: 'bu-a',
              name: 'Applied AI & Risk',
              monthlyBudgetUsd: 4000,
              monthlySpendUsd: 0,
              createdAt: sameTime,
              teams: [],
            },
          ],
        },
      ],
    };

    assignUnitColors(tree as never);
    expect(getUnitColorVersion()).toBe(before + 1);
    expect(listener).toHaveBeenCalledTimes(1);

    // Applied AI & Risk sorts before Digital Banking Apps alphabetically on tied createdAt
    expect(colorFor('unit', 'bu-a')).toBe(SERIES_COLORS[0]);
    expect(colorFor('unit', 'bu-b')).toBe(SERIES_COLORS[1]);
    // Teams share their BU color in 'unit' family, and get distinct sibling colors in 'team' family
    expect(colorFor('unit', 't-1')).toBe(SERIES_COLORS[1]);
    expect(colorFor('unit', 't-2')).toBe(SERIES_COLORS[1]);
    expect(colorFor('team', 't-1')).toBe(SERIES_COLORS[0]);
    expect(colorFor('team', 't-2')).toBe(SERIES_COLORS[1]);

    // Reversed input order produces identical assignments
    assignUnitColors({
      organizations: [
        {
          ...tree.organizations[0],
          businessUnits: [...tree.organizations[0].businessUnits].reverse(),
        },
      ],
    } as never);
    expect(colorFor('unit', 'bu-a')).toBe(SERIES_COLORS[0]);
    expect(colorFor('unit', 'bu-b')).toBe(SERIES_COLORS[1]);
    expect(colorFor('team', 't-1')).toBe(SERIES_COLORS[0]);
    expect(colorFor('team', 't-2')).toBe(SERIES_COLORS[1]);

    unsub();
  });

  it('uses canonical kind colors for inbox, request outcomes, and tools', () => {
    expect(colorFor('kind', 'budget')).toBe('var(--bad-fill)');
    expect(colorFor('kind', 'spend')).toBe('var(--hot-fill)');
    expect(colorFor('kind', 'cheaper')).toBe('var(--heat-2)');
    expect(colorFor('kind', 'stopped')).toBe('var(--warn-fill)');
    expect(colorFor('kind', 'file_io')).toBe(SERIES_COLORS[0]);
    expect(colorFor('kind', 'mcp')).toBe(SERIES_COLORS[1]);
    expect(colorFor('kind', 'browser')).toBe(SERIES_COLORS[2]);
  });
});
