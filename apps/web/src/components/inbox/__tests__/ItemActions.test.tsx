import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InboxItemDetail } from '@agy/shared';
import { RouterProvider } from '../../../router';
import { ToastProvider } from '../../ToastProvider';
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

function makeDetail(overrides: Partial<InboxItemDetail['item']> = {}): InboxItemDetail {
  return {
    item: {
      id: 'spend:anm-42',
      kind: 'spend',
      title: 'Engineering spent $840',
      detail: '3.2x daily baseline ($260)',
      urgent: true,
      scopeType: 'bu',
      scopeId: 'bu-eng',
      scopeName: 'Engineering',
      amountUsd: 840,
      openedAt: '2026-12-26T10:00:00Z',
      count: 1,
      actions: ['resolve', 'open'],
      note: null,
      openPath: '/costs?scopeType=bu&scopeId=bu-eng',
      openLabel: 'Open costs',
      ...overrides,
    },
    headline: 'Engineering spent $840',
    quote: null,
    facts: [],
    daily: [],
    dailyTitle: null,
    breakdown: [],
    breakdownTitle: null,
    effects: [],
    effectsTitle: null,
    records: [],
    maxApproveUsd: null,
    picture: null,
  };
}

function renderActions(detail: InboxItemDetail): string {
  return renderToStaticMarkup(
    createElement(
      RouterProvider,
      null,
      createElement(
        ToastProvider,
        null,
        createElement(ItemActions, { detail, onCompleted: () => {} }),
      ),
    ),
  );
}

describe('Inbox ItemActions spend anomaly false-positive dismissal', () => {
  it('renders Dismiss as false positive beside Resolve for actionable spend anomalies', () => {
    const html = renderActions(makeDetail());
    expect(html).toContain('Resolve');
    expect(html).toContain('Dismiss as false positive');
    expect(html).toContain('data-testid="inbox-dismiss-false-positive"');
  });

  it('hides Dismiss as false positive for read-only spend items and non-spend inbox items', () => {
    const readOnlySpendHtml = renderActions(makeDetail({ actions: ['open'] }));
    expect(readOnlySpendHtml).not.toContain('Dismiss as false positive');

    const budgetAlertHtml = renderActions(
      makeDetail({ id: 'budget:bu-eng', kind: 'budget', actions: ['acknowledge', 'open'] }),
    );
    expect(budgetAlertHtml).toContain('Acknowledge');
    expect(budgetAlertHtml).not.toContain('Dismiss as false positive');
  });
});
