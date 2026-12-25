import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getDeepDiveAttribution,
  getDeepDiveCohorts,
  getDeepDiveCompare,
  getDeepDiveGovernance,
  getDeepDiveReliability,
  getDeepDiveRunway,
  getDeepDiveSessions,
  getToolDeepDiveDiagnostics,
} from '../../../api/deepDive';
import { getSeries } from '../../../api/series';
import { PeriodPicker, validateCustomDateRange } from '../../ui/PeriodPicker';
import { formatCustomRangeLabel, isValidYmd, resolveSelectedPeriod } from '../../ui/ScopeBar';
import {
  DualAxisChart,
  HourGrid,
  MatrixHeatmap,
  PercentileBandChart,
  QuadrantScatterChart,
  RunwayCountdownChart,
  StackedAreaChart,
  StepsChart,
  formatCount,
  formatMoney,
  formatPercentWhole,
} from '../index';
import { buildDualAxisDrawing } from '../DualAxisChart';
import { buildHourGridDrawing } from '../GridCharts';
import { buildMatrixHeatmapDrawing } from '../MatrixHeatmap';
import { buildPercentileBandDrawing } from '../PercentileBandChart';
import { buildQuadrantScatterDrawing } from '../QuadrantScatterChart';
import { buildRunwayCountdownDrawing } from '../RunwayCountdownChart';
import { buildStackedAreaDrawing } from '../StackedAreaChart';
import { buildStepsDrawing, type StepItem } from '../StepsChart';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function renderSvgMarkup(node: React.ReactNode): string {
  return renderToStaticMarkup(createElement('svg', { width: 720, height: 320 }, node));
}

describe('StackedAreaChart', () => {
  const x = ['Dec 1', 'Dec 2', 'Dec 3', 'Dec 4', 'Dec 5'];
  const series = [
    { id: 'gemini', label: 'Gemini Pro', values: [120, 145, 160, 140, 185], color: 'var(--viz-1)' },
    { id: 'claude', label: 'Claude Sonnet', values: [80, 95, 85, 110, 90], color: 'var(--viz-2)' },
    { id: 'other', label: 'Other models', values: [25, 20, 30, 15, 25], color: 'var(--viz-0)' },
  ];

  it('renders frame, clickable legend pills, table toggle, and smooth stacked SVG paths', () => {
    const html = renderToStaticMarkup(
      createElement(StackedAreaChart, {
        label: 'Daily spend by model',
        x,
        series,
        formatValue: formatMoney,
      }),
    );
    expect(html).toContain('data-viz="StackedAreaChart"');
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Series legend"');
    expect(html).toContain('Gemini Pro');
    expect(html).toContain('Claude Sonnet');
    expect(html).toContain('See the numbers');

    const drawing = buildStackedAreaDrawing(720, 276, {
      uid: 'test-stack',
      x,
      series: series.map((s) => ({ ...s, resolvedColor: s.color })),
      format: formatMoney,
    });
    const svg = renderSvgMarkup(drawing.svg);
    expect(svg).toContain('<linearGradient');
    expect(svg).toContain('<path');
    expect(svg).not.toMatch(/NaN|Infinity/);

    expect(drawing.count).toBe(5);
    const hover = drawing.point(4);
    expect(hover.title).toBe('Dec 5');
    expect(hover.rows.some((r) => r.label === 'Total' && r.value === '$300')).toBe(true);
  });

  it('supports 100% normalized share mode and single-point / empty states cleanly', () => {
    const normalizedDrawing = buildStackedAreaDrawing(640, 260, {
      uid: 'test-norm',
      x,
      series: series.map((s) => ({ ...s, resolvedColor: s.color })),
      normalized: true,
      format: formatMoney,
    });
    const normSvg = renderSvgMarkup(normalizedDrawing.svg);
    expect(normSvg).toContain('100%');
    expect(normSvg).not.toMatch(/NaN|Infinity/);
    expect(normalizedDrawing.point(0).rows.some((r) => r.value.includes('100%'))).toBe(true);

    // Single-point fallback draws bars without NaN
    const single = buildStackedAreaDrawing(500, 240, {
      uid: 'test-single',
      x: ['Dec 1'],
      series: series.map((s) => ({ ...s, values: [s.values[0]], resolvedColor: s.color })),
      format: formatMoney,
    });
    expect(renderSvgMarkup(single.svg)).toContain('<rect');
    expect(renderSvgMarkup(single.svg)).not.toMatch(/NaN|Infinity/);

    // Empty state
    const emptyHtml = renderToStaticMarkup(
      createElement(StackedAreaChart, { label: 'Empty spend', x: [], series: [] }),
    );
    expect(emptyHtml).toContain('Nothing to show for this period');
  });
});

describe('DualAxisChart', () => {
  const x = ['Dec 1', 'Dec 2', 'Dec 3', 'Dec 4', 'Dec 5', 'Dec 6'];
  const left = {
    label: 'Daily requests',
    values: [4200, 5100, 4800, 6200, 5900, 6400],
    color: 'var(--viz-1)',
    format: formatCount,
    kind: 'columns' as const,
  };
  const right = {
    label: 'Availability',
    values: [99.8, 99.6, 99.2, 99.9, 99.7, 99.8],
    color: 'var(--viz-2)',
    format: (v: number) => `${v.toFixed(1)}%`,
    min: 98,
    max: 100,
  };

  it('renders columns + right-axis line with target, dual axes, and HoverCard rows', () => {
    const html = renderToStaticMarkup(
      createElement(DualAxisChart, {
        label: 'Requests vs availability',
        x,
        left,
        right,
        target: { value: 99.5, label: 'Target 99.5%', axis: 'right' },
      }),
    );
    expect(html).toContain('data-viz="DualAxisChart"');
    expect(html).toContain('Daily requests');
    expect(html).toContain('Availability');
    expect(html).toContain('Target 99.5%');
    expect(html).toContain('See the numbers');

    const drawing = buildDualAxisDrawing(720, 276, {
      uid: 'dual-1',
      x,
      left,
      right,
      target: { value: 99.5, label: 'Target 99.5%', axis: 'right' },
    });
    const svg = renderSvgMarkup(drawing.svg);
    expect(svg).toContain('<rect');
    expect(svg).toContain('<path');
    expect(svg).toContain('<circle');
    expect(svg).toContain('Target 99.5%');
    expect(svg).not.toMatch(/NaN|Infinity/);

    const pt = drawing.point(3);
    expect(pt.rows).toHaveLength(2);
    expect(pt.rows[0].label).toBe('Daily requests');
    expect(pt.rows[1].label).toBe('Availability');
  });

  it('supports area mode on the left axis and empty data gracefully', () => {
    const areaDrawing = buildDualAxisDrawing(680, 260, {
      uid: 'dual-area',
      x,
      left: { ...left, kind: 'area' },
      right: { ...right, values: [99.8, null, 99.4, 99.9, null, 99.7] },
    });
    const svg = renderSvgMarkup(areaDrawing.svg);
    expect(svg).toContain('<linearGradient');
    expect(svg).not.toMatch(/NaN|Infinity/);
    expect(areaDrawing.point(1).rows[1].value).toBe('No data');

    const emptyHtml = renderToStaticMarkup(
      createElement(DualAxisChart, { label: 'Empty dual', x: [], left, right }),
    );
    expect(emptyHtml).toContain('Nothing to show for this period');
  });
});

describe('MatrixHeatmap', () => {
  const rows = [
    { key: 'w1', label: 'Nov 10 cohort', subtitle: '48 users' },
    { key: 'w2', label: 'Nov 17 cohort', subtitle: '52 users' },
  ];
  const cols = [
    { key: 'p0', label: 'W0' },
    { key: 'p1', label: 'W1' },
    { key: 'p2', label: 'W2' },
  ];
  const cells = [
    { rowKey: 'w1', colKey: 'p0', value: 100, display: '100%' },
    { rowKey: 'w1', colKey: 'p1', value: 78, display: '78%' },
    { rowKey: 'w1', colKey: 'p2', value: 64, display: '64%' },
    { rowKey: 'w2', colKey: 'p0', value: 100, display: '100%' },
    { rowKey: 'w2', colKey: 'p1', value: 84, display: '84%' },
    { rowKey: 'w2', colKey: 'p2', value: null },
  ];

  it('renders cobalt and risk heatmaps with summary margins, 2D keyboard nav, and onSelect callback', () => {
    const onSelect = vi.fn();
    const html = renderToStaticMarkup(
      createElement(MatrixHeatmap, {
        label: 'Cohort retention matrix',
        rows,
        cols,
        cells,
        format: formatPercentWhole,
        maxValue: 100,
        showRowSummary: true,
        showColSummary: true,
        onSelect,
      }),
    );
    expect(html).toContain('data-viz="MatrixHeatmap"');
    expect(html).toContain('See the numbers');

    const drawing = buildMatrixHeatmapDrawing(720, 260, {
      rows,
      cols,
      cells,
      tone: 'cobalt',
      format: formatPercentWhole,
      maxValue: 100,
      showValues: true,
      showRowSummary: true,
      showColSummary: true,
      onSelect,
    });
    const svg = renderSvgMarkup(drawing.svg);
    expect(svg).toContain('Nov 10 cohort');
    expect(svg).toContain('78%');
    expect(svg).toContain('var(--heat-');
    expect(svg).not.toMatch(/NaN|Infinity/);

    // 2D keyboard navigation
    expect(drawing.move?.(0, 'ArrowRight')).toBe(1);
    expect(drawing.move?.(0, 'ArrowDown')).toBe(3);
    expect(drawing.move?.(4, 'ArrowUp')).toBe(1);

    // Interactive click callback
    const ctrl = drawing.control?.(1);
    expect(ctrl).toBeDefined();
    ctrl?.onSelect?.();
    expect(onSelect).toHaveBeenCalledWith('w1', 'p1');

    // Risk tone renders semantic risk fills
    const riskDrawing = buildMatrixHeatmapDrawing(600, 220, {
      rows,
      cols,
      cells,
      tone: 'risk',
      format: formatPercentWhole,
      maxValue: 100,
    });
    expect(renderSvgMarkup(riskDrawing.svg)).toContain('var(--bad-fill)');
  });

  it('handles empty matrix gracefully', () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(MatrixHeatmap, { label: 'Empty matrix', rows: [], cols: [], cells: [] }),
    );
    expect(emptyHtml).toContain('Nothing to show for this period');
  });
});

describe('PercentileBandChart', () => {
  const tsPoints = [
    {
      label: 'Dec 1',
      p50: 420,
      p95: 1380,
      p99: 2150,
      segments: [
        { id: 'budget', label: 'Budget check', value: 18 },
        { id: 'armor', label: 'Prompt check', value: 45 },
      ],
    },
    { label: 'Dec 2', p50: 390, p95: 1210, p99: 1980 },
    { label: 'Dec 3', p50: 460, p95: 1520, p99: 2420 },
  ];

  const horizontalItems = [
    { id: 'gemini-pro', label: 'Gemini Pro', subtitle: 'Google', p50: 520, p95: 1640, p99: 2450, count: 8400 },
    { id: 'gemini-flash', label: 'Gemini Flash', subtitle: 'Google', p50: 210, p95: 620, p99: 980, count: 14200 },
  ];

  it('renders timeseries mode with shaded ribbon, p95 dashed curve, and decomposition bars', () => {
    const html = renderToStaticMarkup(
      createElement(PercentileBandChart, {
        label: 'Latency over time',
        mode: 'timeseries',
        points: tsPoints,
        target: { value: 2000, label: 'Target 2s' },
      }),
    );
    expect(html).toContain('data-viz="PercentileBandChart"');
    expect(html).toContain('Median');
    expect(html).toContain('p95');
    expect(html).toContain('See the numbers');

    const drawing = buildPercentileBandDrawing(720, 276, {
      mode: 'timeseries',
      points: tsPoints,
      target: { value: 2000, label: 'Target 2s' },
    });
    const svg = renderSvgMarkup(drawing.svg);
    expect(svg).toContain('<path');
    expect(svg).toContain('stroke-dasharray="5 4"');
    expect(svg).toContain('Target 2s');
    expect(svg).not.toMatch(/NaN|Infinity/);
    expect(drawing.point(0).rows.some((r) => r.label === 'Budget check')).toBe(true);
  });

  it('renders horizontal ranked percentile bars with clickable onSelect callback', () => {
    const onSelect = vi.fn();
    const html = renderToStaticMarkup(
      createElement(PercentileBandChart, {
        label: 'Latency by model',
        mode: 'horizontal',
        items: horizontalItems,
        onSelect,
      }),
    );
    expect(html).toContain('data-viz="PercentileBandChart"');
    expect(html).toContain('p99 cap');

    const drawing = buildPercentileBandDrawing(680, 200, {
      mode: 'horizontal',
      items: horizontalItems,
      onSelect,
    });
    const svg = renderSvgMarkup(drawing.svg);
    expect(svg).toContain('Gemini Pro');
    expect(svg).toContain('Gemini Flash');
    expect(svg).toContain('<circle');
    expect(svg).not.toMatch(/NaN|Infinity/);

    drawing.control?.(1).onSelect?.();
    expect(onSelect).toHaveBeenCalledWith('gemini-flash');

    const emptyHtml = renderToStaticMarkup(
      createElement(PercentileBandChart, { label: 'Empty latency', mode: 'timeseries', points: [] }),
    );
    expect(emptyHtml).toContain('Nothing to show for this period');
  });
});

describe('QuadrantScatterChart', () => {
  const points = [
    { id: 'github-mcp', label: 'github-mcp', x: 1420, y: 1.2, size: 420, tone: 'good' as const },
    { id: 'jira-mcp', label: 'jira-mcp', x: 980, y: 12.4, size: 310, tone: 'bad' as const },
    { id: 'sql-mcp', label: 'sql-mcp', x: 180, y: 0.8, size: 85, tone: 'cobalt' as const },
    { id: 'legacy-mcp', label: 'legacy-mcp', x: 120, y: 9.5, size: 60, tone: 'warn' as const },
  ];

  it('renders crosshairs, corner quadrant labels, collision-safe labels, and click selection', () => {
    const onSelect = vi.fn();
    const html = renderToStaticMarkup(
      createElement(QuadrantScatterChart, {
        label: 'MCP server reliability quadrant',
        points,
        xLabel: 'Invocations',
        yLabel: 'Error rate',
        yFormat: (v) => `${v.toFixed(1)}%`,
        quadrantLabels: ['Watch list', 'Noisy bottlenecks', 'Niche reliable', 'High value'],
        onSelect,
      }),
    );
    expect(html).toContain('data-viz="QuadrantScatterChart"');
    expect(html).toContain('See the numbers');

    const drawing = buildQuadrantScatterDrawing(720, 320, {
      points,
      xLabel: 'Invocations',
      yLabel: 'Error rate',
      yFormat: (v) => `${v.toFixed(1)}%`,
      quadrantLabels: ['Watch list', 'Noisy bottlenecks', 'Niche reliable', 'High value'],
      onSelect,
    });
    const svg = renderSvgMarkup(drawing.svg);
    expect(svg).toContain('stroke-dasharray="4 4"');
    expect(svg).toContain('Noisy bottlenecks');
    expect(svg).toContain('High value');
    expect(svg).toContain('<circle');
    expect(svg).not.toMatch(/NaN|Infinity/);

    // Points sorted by X for keyboard navigation: legacy-mcp (120) is index 0
    drawing.control?.(0).onSelect?.();
    expect(onSelect).toHaveBeenCalledWith('legacy-mcp');

    const emptyHtml = renderToStaticMarkup(
      createElement(QuadrantScatterChart, {
        label: 'Empty quadrant',
        points: [],
        xLabel: 'Calls',
        yLabel: 'Errors',
      }),
    );
    expect(emptyHtml).toContain('Nothing to show for this period');
  });
});

describe('RunwayCountdownChart', () => {
  const items = [
    {
      id: 'team-safe',
      label: 'Design Systems',
      daysToDowngrade: null,
      daysToHardStop: null,
      utilizationPct: 38,
      spendUsd: 1900,
      limitUsd: 5000,
      dailyBurnRateUsd: 120,
      risk: 'healthy' as const,
    },
    {
      id: 'team-hot',
      label: 'Core Platform',
      subtitle: 'Engineering',
      daysToDowngrade: 2,
      daysToHardStop: 5,
      utilizationPct: 82,
      spendUsd: 8200,
      limitUsd: 10000,
      dailyBurnRateUsd: 560,
      projectedOverrunUsd: 2100,
      risk: 'critical' as const,
    },
    {
      id: 'team-done',
      label: 'AI Research',
      daysToDowngrade: 0,
      daysToHardStop: 0,
      utilizationPct: 104,
      spendUsd: 15600,
      limitUsd: 15000,
      dailyBurnRateUsd: 1040,
      risk: 'exhausted' as const,
    },
  ];

  it('sorts scopes by urgency, renders elapsed/downgrade/hard-stop markers, and triggers onSelect', () => {
    const onSelect = vi.fn();
    const html = renderToStaticMarkup(
      createElement(RunwayCountdownChart, {
        label: 'Budget runway countdown',
        items,
        daysElapsed: 15,
        daysInMonth: 30,
        onSelect,
      }),
    );
    expect(html).toContain('data-viz="RunwayCountdownChart"');
    expect(html).toContain('Elapsed day');
    expect(html).toContain('90% downgrade');
    expect(html).toContain('100% hard stop');

    const drawing = buildRunwayCountdownDrawing(720, 260, {
      items,
      daysElapsed: 15,
      daysInMonth: 30,
      onSelect,
    });
    const svg = renderSvgMarkup(drawing.svg);
    expect(svg).toContain('Day 15 of 30');
    expect(svg).toContain('Exhausted');
    expect(svg).toContain('5d left');
    expect(svg).toContain('On track');
    expect(svg).not.toMatch(/NaN|Infinity/);

    // Urgency sort places AI Research (exhausted) first, Core Platform (5d left) second
    expect(drawing.point(0).title).toBe('AI Research');
    expect(drawing.point(1).title).toBe('Core Platform');
    drawing.control?.(1).onSelect?.();
    expect(onSelect).toHaveBeenCalledWith('team-hot');

    const emptyHtml = renderToStaticMarkup(
      createElement(RunwayCountdownChart, {
        label: 'Empty runway',
        items: [],
        daysElapsed: 15,
        daysInMonth: 30,
      }),
    );
    expect(emptyHtml).toContain('Nothing to show for this period');
  });
});

describe('Upgraded HourGrid, StepsChart, and PeriodPicker / ScopeBar custom range', () => {
  it('supports metricFormat and unitLabel on HourGrid while keeping default props intact', () => {
    const grid = Array.from({ length: 7 }, (_, r) =>
      Array.from({ length: 24 }, (_, h) => (r === 1 && h === 10 ? 12.5 : 0)),
    );
    const drawing = buildHourGridDrawing(680, 214, {
      grid,
      timezone: 'Asia/Bangkok',
      metricFormat: formatMoney,
      unitLabel: 'Spend',
    });
    const pt = drawing.point(1 * 24 + 10);
    expect(pt.rows).toEqual([{ label: 'Spend', value: '$12.50' }]);
    expect(renderSvgMarkup(drawing.svg)).toContain('Hours in Asia/Bangkok');

    const frameHtml = renderToStaticMarkup(
      createElement(HourGrid, {
        label: 'Spend by weekday and hour',
        grid,
        timezone: 'Asia/Bangkok',
        metricFormat: formatMoney,
        unitLabel: 'Spend',
      }),
    );
    expect(frameHtml).toContain('data-viz="HourGrid"');
  });

  it('makes StepsChart bars clickable when onSelect is provided (both wide and narrow layouts)', () => {
    const steps: StepItem[] = [
      { id: 'base', label: 'Current spend', value: 12000, kind: 'total', color: 'var(--viz-1)' },
      { id: 'cache', label: 'Prompt cache savings', value: -2400, kind: 'change', color: 'var(--good-fill)' },
      { id: 'after', label: 'Projected spend', value: 9600, kind: 'total', color: 'var(--viz-2)' },
    ];
    const onSelect = vi.fn();

    const wide = buildStepsDrawing(720, 260, { steps, onSelect, selected: 1 });
    expect(wide.control?.(1).pressed).toBe(true);
    wide.control?.(1).onSelect?.();
    expect(onSelect).toHaveBeenCalledWith(steps[1], 1);

    const narrow = buildStepsDrawing(300, 260, { steps, onSelect });
    narrow.control?.(0).onSelect?.();
    expect(onSelect).toHaveBeenCalledWith(steps[0], 0);

    const html = renderToStaticMarkup(
      createElement(StepsChart, { label: 'Savings waterfall', steps, onSelect }),
    );
    expect(html).toContain('data-viz="StepsChart"');
  });

  it('validates and resolves custom date ranges cleanly without breaking existing presets', () => {
    expect(isValidYmd('2026-11-01')).toBe(true);
    expect(isValidYmd('2026-02-31')).toBe(false);
    expect(validateCustomDateRange('2026-11-01', '2026-11-14')).toBeNull();
    expect(validateCustomDateRange('2026-11-20', '2026-11-14')).toContain('on or before');
    expect(validateCustomDateRange('2025-01-01', '2026-11-14')).toContain('365');

    const custom = resolveSelectedPeriod({ range: 'custom', from: '2026-11-01', to: '2026-11-14' });
    expect(custom.isCustomRange).toBe(true);
    expect(custom.range).toBe('custom');
    expect(custom.from).toBe('2026-11-01');
    expect(custom.to).toBe('2026-11-14');
    expect(custom.label).toBe(formatCustomRangeLabel('2026-11-01', '2026-11-14'));

    const preset = resolveSelectedPeriod({ range: '7d' });
    expect(preset).toEqual({
      range: '7d',
      month: null,
      from: null,
      to: null,
      isCustomRange: false,
      label: 'Last 7 days',
    });

    const pastMonth = resolveSelectedPeriod({ month: '2026-10', from: '2026-11-01', to: '2026-11-14' });
    expect(pastMonth.isCustomRange).toBe(false);
    expect(pastMonth.month).toBe('2026-10');

    const pickerHtml = renderToStaticMarkup(
      createElement(PeriodPicker, {
        value: 'custom',
        label: 'Nov 1 – Nov 14',
        ranges: [{ id: 'mtd', label: 'This month' }],
        months: ['2026-11'],
        allowCustomRange: true,
        customFrom: '2026-11-01',
        customTo: '2026-11-14',
        onCustomRangeApply: () => {},
        onChange: () => {},
      }),
    );
    expect(pickerHtml).toContain('data-value="custom"');
    expect(pickerHtml).toContain('Nov 1 – Nov 14');
  });
});

describe('Typed deep-dive & extended series API wrappers', () => {
  it('serializes query parameters cleanly for all 8 deep-dive endpoints and getSeries', async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await getSeries(['spend_by_model_day', 'week_hours'], {
      scopeType: 'bu',
      scopeId: 'bu-eng',
      range: '30d',
      source: 'custom_logs',
      provider: 'google',
      modelId: 'gemini-2.5-pro',
      clientSurface: 'antigravity',
      repoSlug: 'acme/platform',
      workflowType: 'interactive_ide',
    });
    await getDeepDiveSessions({ scopeType: 'org', scopeId: 'org-1', from: '2026-11-01', to: '2026-11-14', page: 2, pageSize: 25 });
    await getDeepDiveAttribution({ dimension: 'repo', provider: 'all', repoSlug: 'acme/web' });
    await getDeepDiveGovernance({ downgradePct: 85, hardStopPct: 100, maxInputTokens: 120000 });
    await getDeepDiveReliability({ sloTargetPct: 99.9 });
    await getDeepDiveCohorts({ granularity: 'week', seatPriceUsd: 39 });
    await getDeepDiveRunway({ level: 'team', billingMonth: '2026-12', sortBy: 'daysToHardStop' });
    await getDeepDiveCompare({ scopeType: 'bu', scopeIds: ['bu-1', 'bu-2'], range: '30d' });
    await getToolDeepDiveDiagnostics({ scopeType: 'team', scopeId: 'team-core', clientSurface: 'cli' });

    expect(requestedUrls[0]).toBe(
      '/api/v1/analytics/series?include=spend_by_model_day%2Cweek_hours&scopeType=bu&scopeId=bu-eng&range=30d&source=custom_logs&provider=google&modelId=gemini-2.5-pro&clientSurface=antigravity&repoSlug=acme%2Fplatform&workflowType=interactive_ide',
    );
    expect(requestedUrls[1]).toBe(
      '/api/v1/analytics/deep-dive/sessions?scopeType=org&scopeId=org-1&from=2026-11-01&to=2026-11-14&page=2&pageSize=25',
    );
    expect(requestedUrls[2]).toBe(
      '/api/v1/analytics/deep-dive/attribution?repoSlug=acme%2Fweb&dimension=repo',
    );
    expect(requestedUrls[3]).toBe(
      '/api/v1/analytics/deep-dive/governance?downgradePct=85&hardStopPct=100&maxInputTokens=120000',
    );
    expect(requestedUrls[4]).toBe('/api/v1/analytics/deep-dive/reliability?sloTargetPct=99.9');
    expect(requestedUrls[5]).toBe(
      '/api/v1/analytics/deep-dive/cohorts?granularity=week&seatPriceUsd=39',
    );
    expect(requestedUrls[6]).toBe(
      '/api/v1/analytics/deep-dive/runway?level=team&billingMonth=2026-12&sortBy=daysToHardStop',
    );
    expect(requestedUrls[7]).toBe(
      '/api/v1/analytics/deep-dive/compare?scopeType=bu&scopeIds=bu-1%2Cbu-2&range=30d',
    );
    expect(requestedUrls[8]).toBe(
      '/api/v1/analytics/tools/deep-dive?scopeType=team&scopeId=team-core&clientSurface=cli',
    );
  });
});
