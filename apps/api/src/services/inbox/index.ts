import {
  INBOX_KINDS,
  type InboxCounts,
  type InboxItem,
  type InboxItemDetail,
  type InboxKind,
  type InboxResponse,
  type InboxRoutine,
  type User,
} from '@agy/shared';
import type { AppServices } from '../../routes/context.js';
import {
  InboxHttpError,
  loadSharedContext,
  type InboxListOptions as BaseInboxListOptions,
} from './context.js';
import { getRequestItemDetail, listRequestItems } from './requests.js';
import { getBudgetItemDetail, listBudgetItems } from './budgets.js';
import { getSpendItemDetail, listSpendItems } from './spend.js';
import { getSecurityItemDetail, listSecurityItems } from './security.js';
import { getAccessItemDetail, listAccessItems } from './access.js';

export interface InboxListOptions extends BaseInboxListOptions {
  search?: string;
  modelGardenMaasOnly?: boolean;
}

const INBOX_KIND_LABEL: Record<InboxKind, string> = Object.fromEntries(
  INBOX_KINDS.map((k) => [k.id, k.label]),
) as Record<InboxKind, string>;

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
  const search = options.search?.trim().toLowerCase() ?? '';
  const maasOnly = options.modelGardenMaasOnly === true;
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

  const combinedItems = [
    ...requestItems,
    ...budgetItems,
    ...spendItems,
    ...securityItems,
    ...accessItems,
  ];
  const matchedAllKinds =
    search || maasOnly
      ? combinedItems.filter((item) => {
          if (maasOnly && item.id.startsWith('access:credential:')) {
            return false;
          }
          if (!search) return true;
          const haystack = [
            item.title,
            item.detail,
            item.scopeName ?? '',
            item.note ?? '',
            INBOX_KIND_LABEL[item.kind] ?? item.kind,
            item.kind,
          ]
            .join(' ')
            .toLowerCase();
          return haystack.includes(search);
        })
      : combinedItems;

  const counts: InboxCounts = {
    request: 0,
    budget: 0,
    spend: 0,
    security: 0,
    access: 0,
    all: matchedAllKinds.length,
  };
  let urgent = 0;
  for (const item of matchedAllKinds) {
    counts[item.kind] += 1;
    if (item.urgent) urgent += 1;
  }

  const allItems = sortInboxItems(matchedAllKinds);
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
    urgent,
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
