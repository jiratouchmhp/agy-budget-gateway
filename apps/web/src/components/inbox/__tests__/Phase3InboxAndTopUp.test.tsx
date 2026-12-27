import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxItemDetail, InboxResponse, TopUpRequest } from '@agy/shared';

vi.mock('../../SlideOverDrawer', () => ({
  SlideOverDrawer: ({
    open,
    title,
    subtitle,
    footer,
    children,
  }: {
    open: boolean;
    title: string;
    subtitle?: string;
    footer?: ReactNode;
    children?: ReactNode;
  }) =>
    open
      ? createElement(
          'div',
          { 'data-testid': 'mock-drawer' },
          createElement('h2', null, title),
          subtitle ? createElement('p', null, subtitle) : null,
          children,
          footer,
        )
      : null,
}));
import { EN_COPY } from '../../../i18n/copy.en';
import { RouterProvider } from '../../../router';
import { SessionContext, type Session } from '../../../session';
import { ToastProvider } from '../../ToastProvider';
import { TopUpDrawer } from '../../TopUpDrawer';
import { RequestsTable } from '../../audit/RequestsTable';
import { BudgetPreview } from '../../topup/BudgetPreview';
import { InboxDetailPane } from '../InboxDetailPane';
import { InboxList } from '../InboxList';
import { InboxSummary } from '../InboxSummary';
import { ItemActions } from '../ItemActions';

const originalWindow = (globalThis as { window?: unknown }).window;

beforeEach(() => {
  (globalThis as { window?: unknown }).window = {
    location: { pathname: '/inbox', search: '', hash: '' },
    history: { replaceState() {}, pushState() {} },
    addEventListener() {},
    removeEventListener() {},
    scrollTo() {},
  };
});

afterEach(() => {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

function wrap(node: React.ReactElement, sessionOverrides: Partial<Session> = {}): string {
  const session = {
    role: 'org_admin',
    userId: 'u-admin',
    email: 'admin@acme.test',
    buId: 'bu-eng',
    teamId: 'team-core',
    tree: null,
    can: {
      canIssueEmergencyTopUp: true,
      canApproveTopUps: true,
    },
    ...sessionOverrides,
  } as unknown as Session;

  return renderToStaticMarkup(
    createElement(
      RouterProvider,
      null,
      createElement(
        SessionContext.Provider,
        { value: session },
        createElement(ToastProvider, null, node),
      ),
    ),
  );
}

function makeDailyUserRequestDetail(
  itemOverrides: Partial<InboxItemDetail['item']> = {},
  detailOverrides: Partial<InboxItemDetail> = {},
): InboxItemDetail {
  return {
    item: {
      id: 'request:req-101',
      kind: 'request',
      title: 'Alice Chen requested +$25/day',
      detail: 'Daily allowance reached ($25 of $25 today)',
      urgent: true,
      scopeType: 'user',
      scopeId: 'u-alice',
      scopeName: 'Alice Chen',
      amountUsd: 25,
      openedAt: '2026-12-27T09:00:00Z',
      count: 1,
      actions: ['approve', 'decline', 'open'],
      note: null,
      openPath: '/people?q=alice%40acme.test',
      openLabel: 'Open person',
      targetPeriod: 'daily',
      canWithdraw: false,
      selfAdminOverride: false,
      ...itemOverrides,
    },
    headline: 'Alice Chen requested +$25/day for 7 days',
    quote: 'Running large integration suite today.',
    facts: [
      { label: 'Today', value: '$25 of $25/day (100%)' },
      { label: 'Spent this month', value: '$84' },
    ],
    daily: [
      { date: '2026-12-25', usd: 14 },
      { date: '2026-12-26', usd: 25 },
      { date: '2026-12-27', usd: 25 },
    ],
    dailyTitle: 'Last 14 days',
    breakdown: [{ label: 'Gemini 4 Neon', usd: 62 }],
    breakdownTitle: 'Spend by model',
    effects: [
      { label: 'Daily allowance if approved (until Jan 3)', before: '$25/day', after: '$50/day' },
    ],
    effectsTitle: 'If you approve',
    records: [],
    maxApproveUsd: null,
    targetPeriod: 'daily',
    canWithdraw: false,
    selfAdminOverride: false,
    picture: {
      type: 'budget',
      period: 'daily',
      periodLabel: 'Today',
      spentUsd: 25,
      capUsd: 25,
      capAfterUsd: 50,
      likelyEndUsd: null,
      warnPct: 70,
      cheaperPct: 90,
      parent: { scopeType: 'team', name: 'Core Platform', spentUsd: 400, capUsd: 1000, addUsd: 25 },
    },
    ...detailOverrides,
  };
}

describe('Phase 3 Inbox UX Redesign', () => {
  it('places the Decision Action Bar at the TOP of InboxDetailPane before budget charts and shows daily allowance + reference line', () => {
    const html = wrap(
      createElement(InboxDetailPane, {
        detail: makeDailyUserRequestDetail(),
        loading: false,
        error: null,
        onRetry: () => {},
        onCompleted: () => {},
      }),
    );

    const decisionBarIdx = html.indexOf('data-testid="inbox-decision-bar"');
    const dailyGaugeIdx = html.indexOf('data-testid="inbox-daily-budget-gauge"');
    expect(decisionBarIdx).toBeGreaterThan(-1);
    expect(dailyGaugeIdx).toBeGreaterThan(decisionBarIdx);

    expect(html).toContain('Approve +$25/day');
    expect(html).toContain('Custom amount');
    expect(html).toContain('Decline');
    // Normalizes legacy "Open person" -> "Open in User caps" linking to /budgets/users
    expect(html).toContain('Open in User caps');
    expect(html).toContain('/budgets/users?q=alice%40acme.test');
    expect(html).not.toContain('Open person');
    // Daily gauge & 14-day daily burn chart with daily cap reference line
    expect(html).toContain('Daily allowance after approval');
    expect(html).toContain('$25 of $50/day');
    expect(html).toContain('$25/day</span> → <span class="font-mono-tabular font-semibold text-ink">$50/day');
    expect(html).toContain('Daily burn (last 14 days)');
  });

  it('shows Approve as org admin + audit helper + Withdraw when selfAdminOverride is true', () => {
    const html = wrap(
      createElement(ItemActions, {
        detail: makeDailyUserRequestDetail(
          { canWithdraw: true, selfAdminOverride: true },
          { canWithdraw: true, selfAdminOverride: true },
        ),
        onCompleted: () => {},
      }),
    );

    expect(html).toContain('Approve as org admin (+$25/day)');
    expect(html).toContain('Recorded in the audit log as an org admin self-approval.');
    expect(html).toContain('data-testid="inbox-withdraw-request"');
  });

  it('shows an info Callout and Withdraw request button when a non-approver views their own pending request', () => {
    const html = wrap(
      createElement(ItemActions, {
        detail: makeDailyUserRequestDetail(
          {
            actions: ['open'],
            canWithdraw: true,
            selfAdminOverride: false,
            note: 'Requires an organization administrator to approve your request.',
          },
          { canWithdraw: true, selfAdminOverride: false },
        ),
        onCompleted: () => {},
      }),
    );

    expect(html).toContain('data-testid="inbox-own-request-callout"');
    expect(html).toContain('Waiting for approval');
    expect(html).toContain('Requires an organization administrator to approve your request.');
    expect(html).toContain('Withdraw request');
  });

  it('renders structured category filter pills with live counts and scannable queue rows with search box', () => {
    const list: InboxResponse = {
      items: [
        makeDailyUserRequestDetail().item,
        makeDailyUserRequestDetail({
          id: 'request:req-102',
          scopeType: 'team',
          scopeId: 'team-core',
          scopeName: 'Core Platform',
          title: 'Core Platform requested $500',
          detail: 'Team at 92% of limit',
          amountUsd: 500,
          targetPeriod: 'monthly',
          actions: ['open'],
          canWithdraw: false,
          note: 'Amounts above $250 require organization administrator approval.',
        }).item,
        makeDailyUserRequestDetail({
          id: 'request:req-103',
          scopeName: 'Self Requester',
          actions: ['open'],
          canWithdraw: true,
          note: 'Requesters cannot approve their own budget requests.',
        }).item,
      ],
      counts: { all: 7, request: 3, budget: 2, spend: 1, security: 1, access: 0 },
      page: 1,
      pageSize: 15,
      total: 3,
      totalPages: 1,
      urgent: 1,
      routine: null,
      unavailable: [],
      generatedAt: '2026-12-27T10:00:00Z',
    };

    const summaryHtml = wrap(
      createElement(InboxSummary, {
        list,
        kinds: ['request', 'budget', 'spend', 'security', 'access'],
        active: null,
        onCleared: () => {},
      }),
    );
    expect(summaryHtml).toContain('All');
    expect(summaryHtml).toContain('Budget requests');
    expect(summaryHtml).toContain('Cap alerts');
    expect(summaryHtml).toContain('Spend spikes');
    expect(summaryHtml).toContain('Security');
    expect(summaryHtml).toContain('Access');

    const listHtml = wrap(
      createElement(InboxList, {
        items: list.items,
        selectedId: 'request:req-101',
        onSelect: () => {},
        searchQuery: '',
        onSearchChange: () => {},
        page: 1,
        totalPages: 1,
        total: 3,
        onPageChange: () => {},
      }),
    );
    expect(listHtml).toContain('data-testid="inbox-queue-search"');
    expect(listHtml).toContain('+$25/day');
    expect(listHtml).toContain('Ready to approve');
    expect(listHtml).toContain('+$500 pool');
    expect(listHtml).toContain('Org admin needed');
    expect(listHtml).toContain('Own request');
  });
});

describe('Phase 3 Unified TopUpDrawer & RequestsTable', () => {
  it('previews daily allowance boost for user scope and monthly pool for team scope', () => {
    const dailyHtml = wrap(
      createElement(BudgetPreview, {
        name: 'Alice Chen',
        scopeType: 'user',
        targetPeriod: 'daily',
        budget: { dailySpendUsd: 12, dailyLimitUsd: 25, monthlySpendUsd: 140, monthlyUncapped: true },
        extraUsd: 25,
        copy: EN_COPY,
        money: (v) => `$${v}`,
      }),
    );
    expect(dailyHtml).toContain('Today&#x27;s spend');
    expect(dailyHtml).toContain('Current daily allowance');
    expect(dailyHtml).toContain('New daily allowance');
    expect(dailyHtml).toContain('$25/d → $50/d');

    const monthlyHtml = wrap(
      createElement(BudgetPreview, {
        name: 'Core Platform',
        scopeType: 'team',
        targetPeriod: 'monthly',
        budget: { monthlySpendUsd: 400, effectiveLimitUsd: 1000, monthlyUncapped: false },
        extraUsd: 500,
        copy: EN_COPY,
        money: (v) => `$${v}`,
      }),
    );
    expect(monthlyHtml).toContain('Used this month');
    expect(monthlyHtml).toContain('$1000 → $1500');
  });

  it('offers 1-click Apply immediately (Org admin) for org_admin opening TopUpDrawer for self', () => {
    const html = wrap(
      createElement(TopUpDrawer, {
        target: {
          mode: 'request',
          scopeType: 'user',
          scopeId: 'u-admin',
          scopeName: 'Admin User',
          requesterUserId: 'u-admin',
          dailySpendUsd: 10,
          dailyLimitUsd: 25,
        },
        userRole: 'org_admin',
        currentUserId: 'u-admin',
        onClose: () => {},
        onCompleted: () => {},
      }),
    );
    expect(html).toContain('Apply immediately (Org admin)');
    expect(html).toContain('Submit as request');
    expect(html).toContain('+$10/d');
    expect(html).toContain('+$25/d');
    expect(html).toContain('+$50/d');
    expect(html).toContain('+$100/d');
    expect(html).toContain('1 day (Today)');
  });

  it('renders inline Approve, Decline, Withdraw, and Details actions in RequestsTable', () => {
    const pendingRows: TopUpRequest[] = [
      {
        requestId: 'req-1',
        requesterUserId: 'u-dev',
        requesterEmail: 'dev@acme.test',
        requesterName: 'Dev One',
        scopeType: 'user',
        scopeId: 'u-dev',
        scopeName: 'Dev One',
        requestedUsd: 25,
        durationDays: 7,
        targetPeriod: 'daily',
        justification: 'Release load testing',
        status: 'pending',
        approverEmail: null,
        decisionNote: null,
        decidedAt: null,
        expiresAt: null,
        canDecide: true,
        canWithdraw: false,
        createdAt: '2026-12-27T08:00:00Z',
      },
      {
        requestId: 'req-2',
        requesterUserId: 'u-admin',
        requesterEmail: 'admin@acme.test',
        requesterName: 'Admin User',
        scopeType: 'user',
        scopeId: 'u-admin',
        scopeName: 'Admin User',
        requestedUsd: 50,
        durationDays: 3,
        targetPeriod: 'daily',
        justification: 'Incident investigation',
        status: 'pending',
        approverEmail: null,
        decisionNote: null,
        decidedAt: null,
        expiresAt: null,
        canDecide: true,
        canWithdraw: true,
        selfAdminOverride: true,
        createdAt: '2026-12-27T08:30:00Z',
      },
    ];

    const html = wrap(
      createElement(RequestsTable, {
        rows: pendingRows,
        timeZone: 'UTC',
        onApprove: () => {},
        onDecline: () => {},
        onCancelOrRevoke: () => {},
      }),
    );

    expect(html).toContain('data-testid="topup-approve-req-1"');
    expect(html).toContain('data-testid="topup-decline-req-1"');
    expect(html).toContain('data-testid="topup-details-req-1"');
    expect(html).toContain('/inbox?kind=request&amp;item=request%3Areq-1');
    expect(html).toContain('data-testid="topup-withdraw-req-2"');
    expect(html).toContain('/day');
  });
});
