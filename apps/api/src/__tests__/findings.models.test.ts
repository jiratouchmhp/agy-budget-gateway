import { describe, expect, it } from 'vitest';
import { describeCatalogPrices, describeCatalogSpend, describeProviderKeys, describeTestCost } from '@agy/shared';

const model = (modelId: string, usdPer1m: number) => ({ modelId, displayName: modelId, usdPer1m });

describe('findings about models', () => {
  it('compares the dearest model with the one people use, else with the cheapest', () => {
    const models = [model('Small', 0.5), model('Middle', 8), model('Large', 40)];
    expect(describeCatalogPrices(models, 'output', 'Middle')).toBe('**Large** output costs 5 times **Middle**.');
    expect(describeCatalogPrices(models, 'output')).toBe('**Large** output costs 80 times **Small**.');
    // The dearest is the one people use: compare it with the cheapest.
    expect(describeCatalogPrices(models, 'output', 'Large')).toBe('**Large** output costs 80 times **Small**.');
    expect(describeCatalogPrices([model('A', 10), model('B', 11)], 'input')).toBeNull();
    expect(describeCatalogPrices([model('A', 10)], 'input')).toBeNull();
  });

  it('names the model that takes more of the spend than of the requests', () => {
    const row = (displayName: string, spendPct: number, requestPct: number) => ({ displayName, spendPct, requestPct });
    expect(describeCatalogSpend([row('A', 31.2, 9.8), row('B', 68.8, 90.2)])).toBe('**A** takes 31% of spend from 10% of requests.');
    expect(describeCatalogSpend([row('A', 100, 100)])).toBe('Only **A** was used so far.');
    expect(describeCatalogSpend([row('A', 52, 50), row('B', 48, 50)])).toBeNull();
    expect(describeCatalogSpend([])).toBeNull();
  });

  it('puts the most urgent key first', () => {
    const key = (name: string, daysLeft: number | null, failed = false) => ({ name, daysLeft, failed });
    expect(describeProviderKeys([])).toBeNull();
    expect(describeProviderKeys([key('A', null)])).toEqual({ tone: 'good', title: 'Your key is in order' });
    expect(describeProviderKeys([key('A', 12), key('B', 200)])).toEqual({ tone: 'warn', title: 'A expires in 12 days' });
    expect(describeProviderKeys([key('A', 0)])?.title).toBe('A expires today');
    expect(describeProviderKeys([key('A', 12), key('B', 200, true)])).toEqual({ tone: 'bad', title: 'B failed its last check' });
    expect(describeProviderKeys([key('A', -1), key('B', 200, true)])).toEqual({ tone: 'bad', title: 'A has expired' });
  });

  it('says what made a test expensive', () => {
    expect(describeTestCost([{ label: 'Input', usd: 0.2 }, { label: 'Output', usd: 0.8 }])).toBe('**Output** is 80% of the cost.');
    expect(describeTestCost([{ label: 'Input', usd: 0.4 }, { label: 'Output', usd: 0.35 }, { label: 'Thinking', usd: 0.25 }])).toBeNull();
    expect(describeTestCost([])).toBeNull();
  });
});
