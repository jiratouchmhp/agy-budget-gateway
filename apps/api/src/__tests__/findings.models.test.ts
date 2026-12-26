import { describe, expect, it } from 'vitest';
import { describeCatalogPrices, describeCatalogSpend, describeProviderKeys, describeTestCost } from '@agy/shared';

const model = (modelId: string, usdPer1m: number) => ({ modelId, displayName: modelId, usdPer1m });

describe('findings about models', () => {
  it('compares the highest-priced model with the most-used model, else with the lowest-priced model', () => {
    const models = [model('Small', 0.5), model('Middle', 8), model('Large', 40)];
    expect(describeCatalogPrices(models, 'output', 'Middle')).toBe('**Large** output costs **5×** as much as **Middle**.');
    expect(describeCatalogPrices(models, 'output')).toBe('**Large** output costs **80×** as much as **Small**.');
    // The highest-priced is the one people use: compare it with the lowest-priced.
    expect(describeCatalogPrices(models, 'output', 'Large')).toBe('**Large** output costs **80×** as much as **Small**.');
    expect(describeCatalogPrices([model('A', 10), model('B', 11)], 'input')).toBeNull();
    expect(describeCatalogPrices([model('A', 10)], 'input')).toBeNull();
  });

  it('names the model whose spend share most exceeds its request share', () => {
    const row = (displayName: string, spendPct: number, requestPct: number) => ({ displayName, spendPct, requestPct });
    expect(describeCatalogSpend([row('A', 31.2, 9.8), row('B', 68.8, 90.2)])).toBe(
      '**A** accounts for **31%** of spend from **10%** of requests.',
    );
    expect(describeCatalogSpend([row('A', 100, 100)])).toBe('All recorded usage is on **A**.');
    expect(describeCatalogSpend([row('A', 52, 50), row('B', 48, 50)])).toBeNull();
    expect(describeCatalogSpend([])).toBeNull();
  });

  it('puts the most urgent key first', () => {
    const key = (name: string, daysLeft: number | null, failed = false) => ({ name, daysLeft, failed });
    expect(describeProviderKeys([])).toBeNull();
    expect(describeProviderKeys([key('A', null)])).toEqual({ tone: 'good', title: 'Provider key is healthy' });
    expect(describeProviderKeys([key('A', 12), key('B', 200)])).toEqual({ tone: 'warn', title: 'A expires in 12 days' });
    expect(describeProviderKeys([key('A', 0)])?.title).toBe('A expires today');
    expect(describeProviderKeys([key('A', 12), key('B', 200, true)])).toEqual({
      tone: 'bad',
      title: 'B failed its last health check',
    });
    expect(describeProviderKeys([key('A', -1), key('B', 200, true)])).toEqual({ tone: 'bad', title: 'A has expired' });
  });

  it('says what made a test expensive', () => {
    expect(describeTestCost([{ label: 'Input', usd: 0.2 }, { label: 'Output', usd: 0.8 }])).toBe(
      '**Output** accounts for **80%** of request cost.',
    );
    expect(describeTestCost([{ label: 'Input', usd: 0.4 }, { label: 'Output', usd: 0.35 }, { label: 'Thinking', usd: 0.25 }])).toBeNull();
    expect(describeTestCost([])).toBeNull();
  });
});
