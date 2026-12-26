import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EnrolledDevice,
  PortalCacheHitPoint,
  PortalRepoSpendRow,
  PortalRunningTotalSeries,
  PortalTelemetryHealth,
  PortalWorkflowSpendRow,
  SelfBootstrapResponse,
} from '@agy/shared';
import { getPortalMe } from '../../../api/client';
import { PORTAL_COPY } from '../../../i18n/portalCopy';
import {
  parseConnectLaunchIntent,
  stripTransientConnectSearch,
} from '../../../pages/DeveloperPortalPage';
import { ToastProvider } from '../../ToastProvider';
import { ConnectLaptopCard } from '../connect/ConnectLaptopCard';
import {
  deepLinkForEditor,
  hostnameOf,
  latestActiveDevice,
  normalizeEditorChoice,
  resolveVsixPreconfiguredHost,
  vsixCliCommand,
  type LaptopConnection,
} from '../connect/connection';
import { DesktopPanel } from '../connect/DesktopPanel';
import { IdePanel } from '../connect/IdePanel';
import { resolveConnectLaunchUri, type LaptopLink } from '../connect/useLaptopLink';
import { makeMyFormat } from '../format';
import { MyDevicesCard, formatTelemetryPillText } from '../MyDevicesCard';
import {
  MyEfficiencyCard,
  buildAttributionBarItems,
  computeSeriesCacheAvg,
} from '../MyEfficiencyCard';
import {
  MyRunningTotalCard,
  computeBillingMonthTotalDays,
  computeRunningTotalViewModel,
} from '../MyRunningTotalCard';
import {
  getPortalRangeOptions,
  portalPeriodToRouteParams,
  recentPortalMonths,
  resolvePortalPeriod,
} from '../portalPeriod';
import {
  RecentRequestsCard,
  RequestDetailContent,
  canInspectLiveTrace,
  classifyRequestOutcome,
  filterRecentRequests,
  type RequestItem,
} from '../RecentRequestsCard';

const EN_COPY = PORTAL_COPY.en;
const TH_COPY = PORTAL_COPY.th;
const EN_FMT = makeMyFormat('en', 'UTC');
const TH_FMT = makeMyFormat('th', 'Asia/Bangkok');

const SAMPLE_REQUESTS: RequestItem[] = [
  {
    requestId: 'req-001',
    timestamp: '2026-12-20T10:15:00.000Z',
    requestedModel: 'gemini-2.5-pro',
    servedModel: 'gemini-2.5-pro',
    budgetAction: 'allowed',
    inputTokens: 12000,
    cachedInputTokens: 8400,
    outputTokens: 1500,
    thinkingTokens: 600,
    costUsd: 0.042,
    latencyMs: 1420,
    tokensPerSec: 68.5,
    clientSurface: 'vscode',
    traceId: '0123456789abcdef0123456789abcdef',
  },
  {
    requestId: 'req-002',
    timestamp: '2026-12-20T11:05:00.000Z',
    requestedModel: 'claude-sonnet-4-5',
    servedModel: 'gemini-2.5-flash',
    budgetAction: 'downgraded',
    inputTokens: 9000,
    cachedInputTokens: 3000,
    outputTokens: 900,
    thinkingTokens: 0,
    costUsd: 0.008,
    latencyMs: 640,
    tokensPerSec: 112.0,
    clientSurface: 'cli',
    traceId: 'abcdef0123456789abcdef0123456789',
  },
  {
    requestId: 'req-003',
    timestamp: '2026-12-20T12:30:00.000Z',
    requestedModel: 'gemini-2.5-pro',
    servedModel: 'gemini-2.5-pro',
    budgetAction: 'blocked',
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    costUsd: 0,
    latencyMs: 32,
    tokensPerSec: 0,
    clientSurface: 'antigravity',
    traceId: 'fedcba9876543210fedcba9876543210',
    httpStatus: 429,
  },
];

const MODEL_NAMES = new Map<string, string>([
  ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
  ['gemini-2.5-flash', 'Gemini 2.5 Flash'],
  ['claude-sonnet-4-5', 'Claude Sonnet 4.5'],
]);

const originalWindow = (globalThis as { window?: unknown }).window;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  (globalThis as { window?: unknown }).window = {
    location: { pathname: '/me', search: '', hash: '' },
    history: { replaceState() {}, pushState() {} },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
  };
});

afterEach(() => {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('getPortalMe range query parameter', () => {
  it('forwards optional userId and range cleanly for both positional and object signatures', async () => {
    const calledUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calledUrls.push(String(input));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await getPortalMe();
    await getPortalMe('user-alice');
    await getPortalMe('user-alice', '7d');
    await getPortalMe({ userId: 'user-alice', range: '2026-11' });
    await getPortalMe({ range: '30d' });

    expect(calledUrls).toEqual([
      '/api/v1/portal/me',
      '/api/v1/portal/me?userId=user-alice',
      '/api/v1/portal/me?userId=user-alice&range=7d',
      '/api/v1/portal/me?userId=user-alice&range=2026-11',
      '/api/v1/portal/me?range=30d',
    ]);
  });
});

describe('Portal period picker resolution and URL sync', () => {
  it('resolves mtd, rolling ranges, and YYYY-MM months from either ?month or ?range', () => {
    expect(resolvePortalPeriod({}, 'en')).toEqual({
      portalRange: 'mtd',
      usageRange: 'mtd',
      usageMonth: undefined,
      isCurrentMonth: true,
      label: 'This month',
    });

    expect(resolvePortalPeriod({ range: '7d' }, 'en')).toEqual({
      portalRange: '7d',
      usageRange: '7d',
      usageMonth: undefined,
      isCurrentMonth: false,
      label: 'Last 7 days',
    });

    expect(resolvePortalPeriod({ range: '14d' }, 'th')).toMatchObject({
      portalRange: '14d',
      usageRange: '14d',
      usageMonth: undefined,
      isCurrentMonth: false,
      label: '14 วันล่าสุด',
    });

    expect(resolvePortalPeriod({ month: '2026-11' }, 'en')).toEqual({
      portalRange: '2026-11',
      usageRange: 'mtd',
      usageMonth: '2026-11',
      isCurrentMonth: false,
      label: 'Nov 2026',
    });

    // Also supports ?range=YYYY-MM shared directly
    expect(resolvePortalPeriod({ range: '2026-10' }, 'en')).toEqual({
      portalRange: '2026-10',
      usageRange: 'mtd',
      usageMonth: '2026-10',
      isCurrentMonth: false,
      label: 'Oct 2026',
    });

    // Invalid params safely fall back to mtd
    expect(resolvePortalPeriod({ range: 'invalid' }, 'en').portalRange).toBe('mtd');
  });

  it('produces past 6 YYYY-MM months and round-trips route params cleanly', () => {
    const months = recentPortalMonths(6, new Date('2026-12-25T00:00:00Z'));
    expect(months).toEqual(['2026-11', '2026-10', '2026-09', '2026-08', '2026-07', '2026-06']);
    expect(getPortalRangeOptions('en').map((r) => r.id)).toEqual(['mtd', '7d', '14d', '30d']);
    expect(portalPeriodToRouteParams('mtd')).toEqual({ month: undefined, range: undefined });
    expect(portalPeriodToRouteParams('30d')).toEqual({ month: undefined, range: '30d' });
    expect(portalPeriodToRouteParams('2026-11')).toEqual({ month: '2026-11', range: undefined });
  });
});

describe('MyRunningTotalCard cumulative burn vs cap forecast', () => {
  const sampleRunningTotal: PortalRunningTotalSeries = {
    days: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'],
    dailyUsd: [4, 5, 6, 5, 5],
    cumulativeUsd: [4, 9, 15, 20, 25],
    projectedEomUsd: 42,
    monthlyCapUsd: 35,
    downgradeUsd: 31.5,
  };

  it('computes month length and running total view model for mtd vs past/rolling periods', () => {
    expect(computeBillingMonthTotalDays(['2026-12-01', '2026-12-02'], true)).toBe(31);
    expect(computeBillingMonthTotalDays(['2026-11-01', '2026-11-02'], true)).toBe(30);
    expect(computeBillingMonthTotalDays(['2026-12-01', '2026-12-02'], false)).toBe(2);

    const mtdVm = computeRunningTotalViewModel({
      runningTotal: sampleRunningTotal,
      periodRange: 'mtd',
      policy: undefined,
    });
    expect(mtdVm.totalDays).toBe(31);
    expect(mtdVm.capUsd).toBe(35);
    expect(mtdVm.cheaperPct).toBe(90);
    expect(mtdVm.projectedEndUsd).toBe(42);

    const pastVm = computeRunningTotalViewModel({
      runningTotal: sampleRunningTotal,
      periodRange: '2026-11',
      policy: undefined,
    });
    expect(pastVm.totalDays).toBe(5);
    expect(pastVm.projectedEndUsd).toBeNull();
  });

  it('renders RunningTotal SVG with cap, downgrade threshold, and EN/TH copy', () => {
    const htmlEn = renderToStaticMarkup(
      createElement(MyRunningTotalCard, {
        runningTotal: sampleRunningTotal,
        periodRange: 'mtd',
        periodLabel: 'This month',
        policy: undefined,
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(htmlEn).toContain('portal-running-total-card');
    expect(htmlEn).toContain('data-viz="RunningTotal"');
    expect(htmlEn).toContain('Cumulative spend and cap pace');
    expect(htmlEn).toContain('Fallback threshold (90%)');
    expect(htmlEn).toContain('$31.50');
    expect(htmlEn).toContain('$35');
    expect(htmlEn).toContain('$42');

    const htmlTh = renderToStaticMarkup(
      createElement(MyRunningTotalCard, {
        runningTotal: sampleRunningTotal,
        periodRange: 'mtd',
        periodLabel: 'เดือนนี้',
        policy: undefined,
        copy: TH_COPY,
        format: TH_FMT,
      }),
    );
    expect(htmlTh).toContain('ค่าใช้จ่ายสะสมและแนวโน้มเทียบวงเงิน');
    expect(htmlTh).toContain('เกณฑ์สลับโมเดลสำรอง (90%)');

    const emptyHtml = renderToStaticMarkup(
      createElement(MyRunningTotalCard, {
        runningTotal: {
          days: ['2026-12-01'],
          dailyUsd: [0],
          cumulativeUsd: [0],
          projectedEomUsd: 0,
          monthlyCapUsd: 35,
          downgradeUsd: 31.5,
        },
        periodRange: 'mtd',
        periodLabel: 'This month',
        policy: undefined,
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(emptyHtml).toContain('No cumulative spend in this period');
  });
});

describe('MyEfficiencyCard cache-hit trend and attribution', () => {
  const cacheSeries: PortalCacheHitPoint[] = [
    { day: '2026-12-18', cacheHitPct: 58, requests: 10 },
    { day: '2026-12-19', cacheHitPct: 0, requests: 0 },
    { day: '2026-12-20', cacheHitPct: 72, requests: 20 },
  ];
  const repos: PortalRepoSpendRow[] = [
    { repoSlug: 'acme/platform-api', costUsd: 18.4, requests: 45 },
    { repoSlug: 'acme/billing-worker', costUsd: 6.2, requests: 12 },
  ];
  const workflows: PortalWorkflowSpendRow[] = [
    { workflowType: 'interactive_ide', costUsd: 19.1, requests: 48 },
    { workflowType: 'ci_agent', costUsd: 5.5, requests: 9 },
  ];

  it('weights cache hit average by active requests and formats repo/workflow BarList rows', () => {
    // (58*10 + 72*20) / 30 = 67.333...
    expect(computeSeriesCacheAvg(cacheSeries)).toBeCloseTo(67.333, 2);

    const repoBars = buildAttributionBarItems({
      tab: 'repos',
      byRepo: repos,
      byWorkflow: workflows,
      format: EN_FMT,
    });
    expect(repoBars.map((b) => b.label)).toEqual(['acme/platform-api', 'acme/billing-worker']);

    const wfBarsTh = buildAttributionBarItems({
      tab: 'workflows',
      byRepo: repos,
      byWorkflow: workflows,
      format: TH_FMT,
    });
    expect(wfBarsTh.map((b) => b.label)).toEqual(['โปรแกรมแก้ไขโค้ด', 'เอเจนต์ CI']);
  });

  it('renders TrendChart with team-average target and side-by-side My Repos & Workflows BarList', () => {
    const html = renderToStaticMarkup(
      createElement(MyEfficiencyCard, {
        cacheHitSeries: cacheSeries,
        teamAvgCacheHitPct: 60,
        personalCacheHitRatePct: 67.3,
        byRepo: repos,
        byWorkflow: workflows,
        isCurrentPeriod: true,
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(html).toContain('portal-efficiency-card');
    expect(html).toContain('data-viz="TrendChart"');
    expect(html).toContain('data-viz="bar-list"');
    expect(html).toContain('Repositories and workflows');
    expect(html).toContain('acme/platform-api');
    expect(html).toContain('portal-attr-tab-repos');
    expect(html).toContain('portal-attr-tab-workflows');
  });
});

describe('RecentRequestsCard filters, RBAC trace guard, and inline request detail', () => {
  it('forbids live /logs/traces calls for developer role while allowing authorized previewers', () => {
    expect(canInspectLiveTrace('developer')).toBe(false);
    expect(canInspectLiveTrace(null)).toBe(false);
    expect(canInspectLiveTrace(undefined)).toBe(false);
    expect(canInspectLiveTrace('org_admin')).toBe(true);
    expect(canInspectLiveTrace('bu_admin')).toBe(true);
    expect(canInspectLiveTrace('team_manager')).toBe(true);
    expect(canInspectLiveTrace('finops_viewer')).toBe(true);
    expect(canInspectLiveTrace('security_auditor')).toBe(true);
  });

  it('filters requests cleanly by search query, model, and outcome', () => {
    const classified = SAMPLE_REQUESTS.map((req) => ({ req, result: classifyRequestOutcome(req) }));
    expect(classified.map((c) => c.result)).toEqual(['answered', 'cheaper', 'stopped']);

    expect(filterRecentRequests(classified, { query: '', modelId: '', outcome: 'all' }, MODEL_NAMES)).toHaveLength(3);
    expect(filterRecentRequests(classified, { query: '', modelId: '', outcome: 'answered' }, MODEL_NAMES)).toHaveLength(1);
    expect(filterRecentRequests(classified, { query: '', modelId: '', outcome: 'downgraded' }, MODEL_NAMES)).toHaveLength(1);
    expect(filterRecentRequests(classified, { query: '', modelId: '', outcome: 'stopped' }, MODEL_NAMES)).toHaveLength(1);

    expect(
      filterRecentRequests(classified, { query: '', modelId: 'gemini-2.5-flash', outcome: 'all' }, MODEL_NAMES).map(
        (x) => x.req.requestId,
      ),
    ).toEqual(['req-002']);

    expect(
      filterRecentRequests(classified, { query: 'req-001', modelId: '', outcome: 'all' }, MODEL_NAMES).map(
        (x) => x.req.requestId,
      ),
    ).toEqual(['req-001']);
  });

  it('renders filter bar, clickable rows, and inline request detail breakdown cleanly', () => {
    const cardHtml = renderToStaticMarkup(
      createElement(RecentRequestsCard, {
        requests: SAMPLE_REQUESTS,
        names: MODEL_NAMES,
        role: 'developer',
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(cardHtml).toContain('portal-requests-filter-bar');
    expect(cardHtml).toContain('portal-requests-search');
    expect(cardHtml).toContain('portal-requests-model-filter');
    expect(cardHtml).toContain('portal-requests-outcome-filter');
    expect(cardHtml).toContain('portal-request-inspect-btn');

    const downgradedItem = { req: SAMPLE_REQUESTS[1], result: classifyRequestOutcome(SAMPLE_REQUESTS[1]) };
    const detailHtml = renderToStaticMarkup(
      createElement(RequestDetailContent, {
        item: downgradedItem,
        names: MODEL_NAMES,
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(detailHtml).toContain('portal-request-detail-content');
    expect(detailHtml).toContain('Claude Sonnet 4.5');
    expect(detailHtml).toContain('Gemini 2.5 Flash');
    expect(detailHtml).toContain('Routed to a fallback model');
    expect(detailHtml).toContain('640ms');
    expect(detailHtml).toContain('112.0 tok/s');
  });
});

describe('MyDevicesCard Tool Telemetry status pill', () => {
  const sampleDevices: EnrolledDevice[] = [
    {
      deviceId: 'dev-1',
      userId: 'user-alice',
      userEmail: 'alice@example.com',
      deviceName: 'Alice MacBook Pro',
      os: 'macos',
      arch: 'arm64',
      clientVersion: '1.1.0',
      jwkThumbprint: 'abcdef1234567890abcdef',
      status: 'active',
      createdAt: '2026-12-01T00:00:00.000Z',
      lastSeenAt: '2026-12-24T12:00:00.000Z',
      revokedAt: null,
      revokeReason: null,
    },
  ];

  it('formats active and wire-only telemetry pill text cleanly', () => {
    const activeHealth: PortalTelemetryHealth = {
      otlpActive: true,
      lastOtlpAt: '2026-12-24T12:00:00.000Z',
      lastClientVersion: '1.1.0',
      lastClientSurface: 'vscode',
      lastRepoSlug: 'acme/platform-api',
    };
    expect(formatTelemetryPillText(activeHealth, 'en')).toEqual({
      active: true,
      text: 'Active · v1.1.0 · acme/platform-api',
    });

    const inactiveHealth: PortalTelemetryHealth = {
      otlpActive: false,
      lastOtlpAt: null,
      lastClientVersion: null,
      lastClientSurface: null,
      lastRepoSlug: null,
    };
    expect(formatTelemetryPillText(inactiveHealth, 'en')).toEqual({
      active: false,
      text: 'Gateway telemetry only',
    });
  });

  it('renders Client Telemetry status pill inside MyDevicesCard for both active and inactive states', () => {
    const activeHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(MyDevicesCard, {
          userId: 'user-alice',
          initial: sampleDevices,
          max: 2,
          canDisconnect: true,
          telemetryHealth: {
            otlpActive: true,
            lastOtlpAt: '2026-12-24T12:00:00.000Z',
            lastClientVersion: '1.1.0',
            lastClientSurface: 'vscode',
            lastRepoSlug: 'acme/platform-api',
          },
          copy: EN_COPY,
          format: EN_FMT,
          onChanged: () => {},
        }),
      ),
    );
    expect(activeHtml).toContain('portal-telemetry-health');
    expect(activeHtml).toContain('Client telemetry');
    expect(activeHtml).toContain('Active · v1.1.0 · acme/platform-api');

    const wireHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(MyDevicesCard, {
          userId: 'user-alice',
          initial: sampleDevices,
          max: 2,
          canDisconnect: true,
          telemetryHealth: {
            otlpActive: false,
            lastOtlpAt: null,
            lastClientVersion: null,
            lastClientSurface: null,
            lastRepoSlug: null,
          },
          copy: EN_COPY,
          format: EN_FMT,
          onChanged: () => {},
        }),
      ),
    );
    expect(wireHtml).toContain('Gateway telemetry only');
    expect(wireHtml).toContain('Run agy-connect doctor to troubleshoot.');
  });
});

describe('Track 2 Developer Portal 3-step connect & tool-launch flow (EN + TH)', () => {
  const sampleBootstrap: SelfBootstrapResponse = {
    bootstrapCode: 'boot_abc12345',
    expiresAt: '2026-12-26T06:00:00.000Z',
    brokerUrl: 'https://ai-portal.acme.com/api/v1/broker',
    gatewayUrl: 'https://ai-gateway.acme.com',
    controlPlaneUrl: 'https://ai-portal.acme.com',
    deepLinks: {
      antigravityIde: 'antigravity://antigravity.agy-connect/enroll?code=boot_abc12345',
      desktopApp: 'agy-connect://enroll?code=boot_abc12345',
      vscode: 'vscode://antigravity.agy-connect/enroll?code=boot_abc12345',
      vscodeInsiders: 'vscode-insiders://antigravity.agy-connect/enroll?code=boot_abc12345',
    },
  };

  const sampleConnection: LaptopConnection = {
    gatewayUrl: 'https://ai-gateway.acme.com',
    controlPlaneUrl: 'https://ai-portal.acme.com',
    brokerUrl: 'https://ai-portal.acme.com/api/v1/broker',
    setupUrl: 'https://ai-portal.acme.com/api/v1/setup',
    cloudIdeUrl: '',
    marketplaceUrl: 'https://open-vsx.org/extension/antigravity/agy-connect',
    checksumsUrl: 'https://ai-portal.acme.com/api/v1/setup/checksums.txt',
    artifacts: [
      {
        id: 'extension-vsix',
        kind: 'vsix',
        os: 'all',
        arch: 'universal',
        filename: 'agy-connect.vsix',
        available: true,
        sizeBytes: 49152,
        sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        downloadUrl: 'https://ai-portal.acme.com/api/v1/setup/extension.vsix',
      },
      {
        id: 'macos-pkg',
        kind: 'installer',
        os: 'macos',
        arch: 'universal',
        filename: 'agy-connect.pkg',
        available: true,
        sizeBytes: 12 * 1024 * 1024,
        sha256: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
        downloadUrl: 'https://ai-portal.acme.com/api/v1/setup/agy-connect.pkg',
      },
    ],
    channels: ['ide_extension', 'desktop_installer'],
    primaryChannel: 'ide_extension',
  };

  const activeDevice: EnrolledDevice = {
    deviceId: 'dev-mbp',
    userId: 'user-alice',
    userEmail: 'alice@acme.com',
    deviceName: 'Alice MacBook Pro',
    os: 'macos',
    arch: 'arm64',
    clientVersion: '1.2.0',
    jwkThumbprint: 'thumbprint123456',
    status: 'active',
    createdAt: '2026-12-20T00:00:00.000Z',
    lastSeenAt: '2026-12-26T05:00:00.000Z',
    revokedAt: null,
    revokeReason: null,
  };

  const idleLink: LaptopLink = {
    busy: null,
    made: null,
    error: null,
    connect: async () => {},
  };

  it('extracts real hostnames while skipping placeholder .example/.example.com domains', () => {
    expect(hostnameOf('https://ai-portal.acme.com/api/v1/broker')).toBe('ai-portal.acme.com');
    expect(hostnameOf('http://localhost:8080/me')).toBe('localhost');
    expect(hostnameOf('https://portal.example.com')).toBeNull();
    expect(hostnameOf('https://gateway.example')).toBeNull();
    expect(hostnameOf('https://example.com')).toBeNull();
    expect(hostnameOf('not-a-url')).toBeNull();
    expect(hostnameOf('')).toBeNull();
  });

  it('maps editor choices to exact URI schemes and CLI install commands', () => {
    expect(normalizeEditorChoice('VSCode')).toBe('vscode');
    expect(normalizeEditorChoice('vscode-insiders')).toBe('vscode-insiders');
    expect(normalizeEditorChoice('antigravity')).toBe('antigravity');
    expect(normalizeEditorChoice('unknown')).toBeNull();

    expect(resolveConnectLaunchUri('ide', sampleBootstrap, 'antigravity')).toBe(
      sampleBootstrap.deepLinks.antigravityIde,
    );
    expect(resolveConnectLaunchUri('ide', sampleBootstrap, 'vscode')).toBe(
      sampleBootstrap.deepLinks.vscode,
    );
    expect(resolveConnectLaunchUri('ide', sampleBootstrap, 'vscode-insiders')).toBe(
      sampleBootstrap.deepLinks.vscodeInsiders,
    );
    expect(resolveConnectLaunchUri('desktop', sampleBootstrap)).toBe(
      sampleBootstrap.deepLinks.desktopApp,
    );

    // Falls back cleanly if backend omitted optional vscode/vscodeInsiders properties
    expect(
      deepLinkForEditor(
        {
          antigravityIde: 'antigravity://antigravity.agy-connect/enroll?code=boot_x',
          desktopApp: 'agy-connect://enroll?code=boot_x',
        },
        'vscode',
      ),
    ).toBe('vscode://antigravity.agy-connect/enroll?code=boot_x');

    expect(vsixCliCommand('antigravity')).toBe('antigravity --install-extension ~/Downloads/agy-connect.vsix');
    expect(vsixCliCommand('vscode')).toBe('code --install-extension ~/Downloads/agy-connect.vsix');
    expect(vsixCliCommand('vscode-insiders')).toBe(
      'code-insiders --install-extension ~/Downloads/agy-connect.vsix',
    );
  });

  it('parses ?connect, ?editor, and ?from=extension query params and strips only transient params', () => {
    expect(parseConnectLaunchIntent('?connect=ide&editor=vscode&from=extension')).toEqual({
      channel: 'ide_extension',
      editor: 'vscode',
      fromExtension: true,
    });
    expect(parseConnectLaunchIntent('?connect=desktop')).toEqual({
      channel: 'desktop_installer',
      editor: undefined,
      fromExtension: false,
    });
    expect(parseConnectLaunchIntent('?connect=ide&editor=vscode-insiders')).toEqual({
      channel: 'ide_extension',
      editor: 'vscode-insiders',
      fromExtension: false,
    });
    expect(parseConnectLaunchIntent('?range=7d')).toBeNull();

    expect(stripTransientConnectSearch('?range=7d&connect=ide&editor=vscode&from=extension')).toBe('?range=7d');
    expect(stripTransientConnectSearch('?connect=desktop')).toBe('');
    expect(stripTransientConnectSearch('?month=2026-11')).toBe('?month=2026-11');
  });

  it('picks latest active device and respects preconfigured host metadata', () => {
    const revokedNewer: EnrolledDevice = {
      ...activeDevice,
      deviceId: 'dev-old',
      deviceName: 'Revoked Laptop',
      status: 'revoked',
      lastSeenAt: '2026-12-26T05:30:00.000Z',
    };
    expect(latestActiveDevice([revokedNewer, activeDevice])?.deviceName).toBe('Alice MacBook Pro');
    expect(latestActiveDevice([revokedNewer])).toBeNull();

    expect(resolveVsixPreconfiguredHost(sampleConnection.artifacts[0], sampleConnection)).toBe('ai-portal.acme.com');
    expect(
      resolveVsixPreconfiguredHost(
        { ...sampleConnection.artifacts[0], preconfiguredForHost: null },
        sampleConnection,
      ),
    ).toBeNull();
    expect(
      resolveVsixPreconfiguredHost(sampleConnection.artifacts[0], {
        ...sampleConnection,
        controlPlaneUrl: 'https://portal.example.com',
        brokerUrl: 'https://broker.example.com',
      }),
    ).toBeNull();
  });

  it('renders IdePanel 3-step flow in English with VS Code selector, pre-configured chip, sidebar fallback, and live status', () => {
    const madeLink: LaptopLink = {
      busy: null,
      made: { target: 'ide', editor: 'vscode', data: sampleBootstrap },
      error: null,
      connect: async () => {},
    };
    const waitingHtml = renderToStaticMarkup(
      createElement(IdePanel, {
        connection: sampleConnection,
        link: madeLink,
        allowed: true,
        activeDevices: 0,
        devices: [],
        onRefreshDevices: () => {},
        requestedEditor: 'vscode',
        fromExtension: true,
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );

    expect(waitingHtml).toContain('portal-ide-editor-selector');
    expect(waitingHtml).toContain('Host-pinned for ai-portal.acme.com');
    expect(waitingHtml).toContain('Auto-updates in IDE');
    expect(waitingHtml).toContain('Package ready · 48 KB');
    expect(waitingHtml).toContain('Extensions → ⋯ → Install from VSIX…');
    expect(waitingHtml).toContain('code --install-extension ~/Downloads/agy-connect.vsix');
    expect(waitingHtml).toContain('Connect in VS Code');
    expect(waitingHtml).toContain('ledger-btn-primary');
    expect(waitingHtml).toContain('Sign In &amp; Connect');
    expect(waitingHtml).toContain('Paste Link or Code');
    expect(waitingHtml).toContain('vscode://antigravity.agy-connect/enroll?code=boot_abc12345');
    expect(waitingHtml).toContain('btn-copy-ide-code');
    expect(waitingHtml).toContain('portal-ide-step3');
    expect(waitingHtml).toContain('127.0.0.1:8787');
    expect(waitingHtml).toContain('Google Antigravity Agent Server');
    expect(waitingHtml).toContain('approved Gateway models');
    expect(waitingHtml).toContain('portal-step3-auto-restore');
    expect(waitingHtml).toContain('portal-step3-integrated-terminal-note');
    expect(waitingHtml).toContain('disconnect, disable, or uninstall the extension');
    expect(waitingHtml).toContain('restores your default native models');
    expect(waitingHtml).not.toContain('config.json');
    expect(waitingHtml).toContain('source ~/.config/antigravity/gateway.env &amp;&amp; agy models');
    expect(waitingHtml).toContain('agy -p &quot;Hello&quot;');
    expect(waitingHtml).toContain('Waiting for your editor to connect…');
    expect(waitingHtml).toContain('Check connection');

    const connectedHtml = renderToStaticMarkup(
      createElement(IdePanel, {
        connection: sampleConnection,
        link: idleLink,
        allowed: true,
        activeDevices: 1,
        devices: [activeDevice],
        onRefreshDevices: () => {},
        requestedEditor: 'vscode',
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(connectedHtml).toContain('Connected · Alice MacBook Pro');
    expect(connectedHtml).toContain('1 active device');
  });

  it('renders IdePanel and DesktopPanel 3-step flows completely localized in Thai (th-TH)', () => {
    const ideThHtml = renderToStaticMarkup(
      createElement(IdePanel, {
        connection: sampleConnection,
        link: idleLink,
        allowed: true,
        activeDevices: 0,
        devices: [],
        onRefreshDevices: () => {},
        requestedEditor: 'vscode',
        copy: TH_COPY,
        format: TH_FMT,
      }),
    );
    expect(ideThHtml).toContain('ล็อกโฮสต์สำหรับ ai-portal.acme.com');
    expect(ideThHtml).toContain('อัปเดตอัตโนมัติใน IDE');
    expect(ideThHtml).toContain('เชื่อมต่อใน VS Code');
    expect(ideThHtml).toContain('เริ่มใช้งานเครื่องมือ AI และตรวจสอบการเชื่อมต่อ');
    expect(ideThHtml).toContain('Google Antigravity Agent Server');
    expect(ideThHtml).toContain('เฉพาะโมเดลจากเกตเวย์ที่หน่วยงานอนุมัติเท่านั้น');
    expect(ideThHtml).toContain('portal-step3-auto-restore');
    expect(ideThHtml).toContain('คืนค่าโมเดลเริ่มต้นเดิมให้อัตโนมัติ');
    expect(ideThHtml).not.toContain('config.json');
    expect(ideThHtml).toContain('รอการเชื่อมต่อจากโปรแกรมแก้ไขโค้ดของคุณ…');
    expect(ideThHtml).toContain('ตรวจสอบการเชื่อมต่อ');
    expect(ideThHtml).not.toContain('Host-pinned for');
    expect(ideThHtml).not.toContain('Check connection');

    const desktopThHtml = renderToStaticMarkup(
      createElement(DesktopPanel, {
        connection: sampleConnection,
        link: idleLink,
        allowed: true,
        activeDevices: 1,
        devices: [activeDevice],
        onRefreshDevices: () => {},
        copy: TH_COPY,
        format: TH_FMT,
      }),
    );
    expect(desktopThHtml).toContain('portal-desktop-step3');
    expect(desktopThHtml).toContain('agy-connect doctor');
    expect(desktopThHtml).toContain('agy -p &quot;Hello&quot;');
    expect(desktopThHtml).toContain('เชื่อมต่อแล้ว · Alice MacBook Pro');
    expect(desktopThHtml).toContain('ใช้งานอยู่ 1 อุปกรณ์');
  });

  it('auto-expands ConnectLaptopCard with anchor id #portal-zero-exposure-connect for deep-link intents', () => {
    const expandedHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(ConnectLaptopCard, {
          connection: sampleConnection,
          activeDevices: 1,
          devices: [activeDevice],
          allowed: true,
          onRefreshDevices: () => {},
          requestedChannel: 'desktop_installer',
          expandNonce: 1,
          copy: EN_COPY,
          format: EN_FMT,
        }),
      ),
    );
    expect(expandedHtml).toContain('id="portal-zero-exposure-connect"');
    expect(expandedHtml).toContain('portal-channel-panel-ide_extension');
    expect(expandedHtml).not.toContain('portal-connect-channel-tabs');
    expect(expandedHtml).not.toContain('portal-channel-panel-desktop_installer');

    const portalSource = readFileSync(
      resolve(import.meta.dirname, '../../../pages/DeveloperPortalPage.tsx'),
      'utf8',
    );
    expect(portalSource).toContain('portal-connect-callout');
    expect(portalSource).not.toContain('ConnectLaptopCard');
    expect(portalSource).not.toContain('MyDevicesCard');
    expect(portalSource).not.toContain('LegacyKeysCard');

    const connectSource = readFileSync(
      resolve(import.meta.dirname, '../../../pages/ConnectToolsPage.tsx'),
      'utf8',
    );
    expect(connectSource).toContain('ConnectLaptopCard');
    expect(connectSource).toContain('expandNonce={appliedConnect?.nonce ?? 1}');
    expect(connectSource).toContain('MyDevicesCard');
    expect(connectSource).not.toContain('LegacyKeysCard');
  });
});

describe('Track 4 typography, jargon, and public repo hygiene guard', () => {
  it('enforces design-system typography tokens, no uppercase, no banned jargon, and clean repo hygiene', () => {
    const forbiddenSize = /\btext-(?:xs|sm|base|lg|xl|[2-9]xl|\[\d+(?:\.\d+)?(?:px|rem|em)\])\b/g;
    const forbiddenCase = /\buppercase\b/g;
    const forbiddenInternalPath = /\/usr\/local\/google\b/gi;
    const files = [
      resolve(import.meta.dirname, '../deepDiveCopy.ts'),
      resolve(import.meta.dirname, '../portalPeriod.ts'),
      resolve(import.meta.dirname, '../MyRunningTotalCard.tsx'),
      resolve(import.meta.dirname, '../MyEfficiencyCard.tsx'),
      resolve(import.meta.dirname, '../RecentRequestsCard.tsx'),
      resolve(import.meta.dirname, '../MyDevicesCard.tsx'),
      resolve(import.meta.dirname, '../usePortalData.ts'),
      resolve(import.meta.dirname, '../connect/ConnectLaptopCard.tsx'),
      resolve(import.meta.dirname, '../connect/IdePanel.tsx'),
      resolve(import.meta.dirname, '../connect/DesktopPanel.tsx'),
      resolve(import.meta.dirname, '../connect/useLaptopLink.ts'),
      resolve(import.meta.dirname, '../connect/connection.ts'),
      resolve(import.meta.dirname, '../../../i18n/copy.en.ts'),
      resolve(import.meta.dirname, '../../../i18n/copy.th.ts'),
      resolve(import.meta.dirname, '../../../pages/DeveloperPortalPage.tsx'),
      resolve(import.meta.dirname, '../../../pages/ConnectToolsPage.tsx'),
    ];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content.match(forbiddenSize), `Forbidden text size in ${file}`).toBeNull();
      expect(content.match(forbiddenCase), `Forbidden uppercase class in ${file}`).toBeNull();
      expect(content.match(forbiddenInternalPath), `Internal path hit in ${file}`).toBeNull();
    }
  });
});
