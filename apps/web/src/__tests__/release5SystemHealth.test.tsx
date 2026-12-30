import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describeHealth, type ComponentHealthCheck } from '@agy/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExtendedOpsHealthSummaryResponse } from '../api/client';
import { UsageRowGapCard, resolveUsageRowGap } from '../pages/SystemHealthPage';
import { RouterProvider } from '../router';

const originalWindow = (globalThis as { window?: unknown }).window;

beforeAll(() => {
  (globalThis as { window?: unknown }).window = {
    location: { pathname: '/health', search: '', hash: '' },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
});

afterAll(() => {
  (globalThis as { window?: unknown }).window = originalWindow;
});

describe('Release 5 #84 (op2): UsageRowGapCard on SystemHealthPage', () => {
  it('resolves usageRowGap or flat bqDroppedRows fields and omits when absent', () => {
    expect(resolveUsageRowGap(null)).toBeNull();
    expect(resolveUsageRowGap({} as ExtendedOpsHealthSummaryResponse)).toBeNull();
    expect(
      resolveUsageRowGap({
        usageRowGap: { today: 3, last7Days: 11, status: 'degraded' },
      } as unknown as ExtendedOpsHealthSummaryResponse),
    ).toEqual({ today: 3, last7Days: 11, status: 'degraded' });
    expect(
      resolveUsageRowGap({
        bqDroppedRowsToday: 0,
        bqDroppedRows7d: 5,
      } as unknown as ExtendedOpsHealthSummaryResponse),
    ).toEqual({ today: 0, last7Days: 5, status: 'degraded' });
    expect(
      resolveUsageRowGap({
        usageRowGap: { today: 0, last7Days: 0, status: 'unknown' },
        bqDroppedRowsToday: 0,
        bqDroppedRows7d: 0,
      } as unknown as ExtendedOpsHealthSummaryResponse),
    ).toEqual({ today: 0, last7Days: 0, status: 'unknown' });
    expect(renderToStaticMarkup(createElement(UsageRowGapCard, { gap: null, canOpenSettings: true }))).toBe('');
  });

  it('renders healthy no-gap state when 0 usage rows were dropped', () => {
    const html = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(UsageRowGapCard, {
          gap: { today: 0, last7Days: 0, status: 'ok' },
          canOpenSettings: true,
        }),
      ),
    );
    expect(html).toContain('health-usage-row-gap-card');
    expect(html).toContain('No gap');
    expect(html).toContain('No usage rows were dropped before saving to BigQuery in the last 7 days.');
  });

  it('renders amber warning with exact count and repair note when usage rows were dropped', () => {
    const html = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(UsageRowGapCard, {
          gap: { today: 12, last7Days: 1250, status: 'degraded' },
          canOpenSettings: true,
        }),
      ),
    );
    expect(html).toContain('health-usage-row-gap-card');
    expect(html).toContain('bg-warn-soft');
    expect(html).toContain(
      '1,250 usage rows could not be saved to BigQuery in the last 7 days. Run the log repair script to restore them.',
    );
    expect(html).toContain('12 today');
    expect(html).toContain('Usage data settings');

    const singularHtml = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(UsageRowGapCard, {
          gap: { today: 0, last7Days: 1, status: 'degraded' },
          canOpenSettings: false,
        }),
      ),
    );
    expect(singularHtml).toContain(
      '1 usage row could not be saved to BigQuery in the last 7 days. Run the log repair script to restore it.',
    );
    expect(singularHtml).not.toContain('Usage data settings');
  });

  it('renders neutral unavailable state instead of green No gap when status is unknown', () => {
    const html = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(UsageRowGapCard, {
          gap: { today: 0, last7Days: 0, status: 'unknown' },
          canOpenSettings: true,
        }),
      ),
    );
    expect(html).toContain('health-usage-row-gap-card');
    expect(html).toContain('Unavailable');
    expect(html).toContain('Could not read the dropped-row counter because the budget cache is not connected.');
    expect(html).toContain('bg-well');
    expect(html).not.toContain('No gap');
    expect(html).not.toContain('bg-good-soft');
    expect(html).not.toContain('bg-warn-soft');
    expect(html).not.toContain('Redis');
    expect(html).not.toContain('—');
    expect(html).not.toContain('text-xs');
  });

  it('reports degraded usage recording in the top headline when other services are healthy', () => {
    const checks: ComponentHealthCheck[] = [
      { id: 'postgres', label: 'Database', status: 'healthy', latencyMs: 5, detail: 'ok' },
      { id: 'gateway', label: 'Gateway', status: 'healthy', latencyMs: 12, detail: 'ok' },
    ];
    const base = {
      checks,
      labelOf: (id: ComponentHealthCheck['id']) => id,
      detailOf: (c: Pick<ComponentHealthCheck, 'detail'>) => c.detail,
      expiredKeys: 0,
      requests: 250,
      failed: 0,
    };

    const degraded = describeHealth({
      ...base,
      usageRowGap: { today: 4, last7Days: 12, status: 'degraded' },
    });
    expect(degraded.tone).toBe('warn');
    expect(degraded.title).toBe('Usage recording needs attention');
    expect(degraded.title).not.toMatch(/healthy/i);
    expect(degraded.detail).toContain('12 usage rows could not be saved to BigQuery in the last 7 days (4 today).');

    const singular = describeHealth({
      ...base,
      usageRowGap: { today: 0, last7Days: 1, status: 'degraded' },
    });
    expect(singular.tone).toBe('warn');
    expect(singular.detail).toContain('1 usage row could not be saved to BigQuery in the last 7 days.');
    expect(singular.detail).not.toContain('today');

    const unknown = describeHealth({
      ...base,
      usageRowGap: { today: 0, last7Days: 0, status: 'unknown' },
    });
    expect(unknown.tone).toBe('good');
    expect(unknown.title).toMatch(/Healthy/);
  });
});
