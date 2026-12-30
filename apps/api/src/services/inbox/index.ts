import {
  type InboxCounts,
  type InboxItem,
  type InboxItemDetail,
  type InboxKind,
  type InboxResponse,
  type InboxRoutine,
  type User,
} from '@agy/shared';
import type { AppServices } from '../../routes/context.js';
import { InboxHttpError, loadSharedContext, type InboxListOptions } from './context.js';
import { getRequestItemDetail, listRequestItems } from './requests.js';
import { getBudgetItemDetail, listBudgetItems } from './budgets.js';
import { getSpendItemDetail, listSpendItems } from './spend.js';
import { getSecurityItemDetail, listSecurityItems } from './security.js';
import { getAccessItemDetail, listAccessItems } from './access.js';

function sortInboxItems(items: InboxItem[]): InboxItem[] {
  return [...items].sort((a, b) => {
    const urgentDiff = Number(b.urgent) - Number(a.urgent);
    if (urgentDiff !== 0) return urgentDiff;
    const timeDiff = Date.parse(b.openedAt) - Date.parse(a.openedAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

export async function listInbox(
  services: AppServices,
  options: InboxListOptions = {},
): Promise<InboxResponse> {
  const now = options.now ?? new Date();
  const page = Math.max(1, Math.floor(options.page ?? 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize ?? 25)));
  const ctx = await loadSharedContext(services, now);

  const unavailable: InboxKind[] = [];
  const runSource = async (kind: InboxKind, fn: () => Promise<InboxItem[]>): Promise<InboxItem[]> => {
    try {
      return await fn();
    } catch (err) {
      unavailable.push(kind);
      options.log?.warn(
        { kind, err: err instanceof Error ? err.message : String(err) },
        'Inbox source failed; continuing with remaining sources',
      );
      return [];
    }
  };

  let routine: InboxRoutine | null = null;
  const [requestItems, budgetItems, spendItems, securityItems, accessItems] = await Promise.all([
    runSource('request', () => listRequestItems(services, ctx, options.authUser)),
    runSource('budget', () => listBudgetItems(services, ctx, options.authUser)),
    runSource('spend', () => listSpendItems(services, ctx, options.authUser)),
    runSource('security', async () => {
      const security = await listSecurityItems(services, ctx, options.authUser);
      routine = security.routine;
      return security.items;
    }),
    runSource('access', () => listAccessItems(services, ctx, options.authUser)),
  ]);

  const counts: InboxCounts = {
    request: requestItems.length,
    budget: budgetItems.length,
    spend: spendItems.length,
    security: securityItems.length,
    access: accessItems.length,
    all:
      requestItems.length +
      budgetItems.length +
      spendItems.length +
      securityItems.length +
      accessItems.length,
  };

  const allItems = sortInboxItems([
    ...requestItems,
    ...budgetItems,
    ...spendItems,
    ...securityItems,
    ...accessItems,
  ]);
  const filtered = options.kind
    ? allItems.filter((item) => item.kind === options.kind)
    : allItems;
  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const offset = (page - 1) * pageSize;

  return {
    items: filtered.slice(offset, offset + pageSize),
    counts,
    page,
    pageSize,
    total,
    totalPages,
    urgent: allItems.filter((item) => item.urgent).length,
    routine,
    unavailable,
    generatedAt: now.toISOString(),
  };
}

export async function getInboxItemDetail(
  services: AppServices,
  id: string,
  options: { authUser?: User; now?: Date } = {},
): Promise<InboxItemDetail | null> {
  const trimmed = id.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0) return null;
  const prefix = trimmed.slice(0, colonIdx);
  const subId = trimmed.slice(colonIdx + 1);
  if (!subId) return null;

  const ctx = await loadSharedContext(services, options.now ?? new Date());
  switch (prefix) {
    case 'request':
      return getRequestItemDetail(services, ctx, subId, options.authUser);
    case 'budget':
      return getBudgetItemDetail(services, ctx, subId, options.authUser);
    case 'spend':
      return getSpendItemDetail(services, ctx, subId, options.authUser);
    case 'security':
      return getSecurityItemDetail(services, ctx, subId, options.authUser);
    case 'access':
      return getAccessItemDetail(services, ctx, subId, options.authUser);
    default:
      return null;
  }
}

export {
  closeAllSpend,
  closeInboxItem,
  closeRoutineFindings,
  type InboxCloseAllSpendResponse,
} from './close.js';
export { InboxHttpError };
