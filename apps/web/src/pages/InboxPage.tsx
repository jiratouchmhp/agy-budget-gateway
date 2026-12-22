import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  INBOX_KINDS,
  type DisplayCurrency,
  type InboxCounts,
  type InboxItemDetail,
  type InboxKind,
  type InboxResponse,
  type UserRole,
} from '@agy/shared';
import { getInbox, getInboxItem } from '../api/inbox';
import { InboxDetailPane } from '../components/inbox/InboxDetailPane';
import { InboxList } from '../components/inbox/InboxList';
import { EmptyNote, LoadError, PageHeader, Skeleton, linkClass } from '../components/ui/Page';
import { Link, useRoute } from '../router';
import { canOpenPage } from '../routes';
import { useSession } from '../session';
import { cn } from '../utils/cn';

const PAGE_SIZE = 25;

const KIND_LABELS: Record<InboxKind, string> = {
  request: 'Requests',
  budget: 'Budgets',
  spend: 'Spend',
  security: 'Security',
  access: 'Access',
};

function visibleKindsForRole(role: UserRole | null, counts: InboxCounts | null): InboxKind[] {
  let base: InboxKind[];
  switch (role) {
    case 'team_manager':
      base = ['request', 'budget', 'spend'];
      break;
    case 'finops_viewer':
      base = ['budget', 'spend'];
      break;
    case 'security_auditor':
      base = ['budget', 'spend', 'security'];
      break;
    case 'org_admin':
    case 'bu_admin':
    default:
      base = ['request', 'budget', 'spend', 'security', 'access'];
      break;
  }
  if (!counts) return base;
  // Always keep any kind that actually has waiting items for this user.
  return INBOX_KINDS.map((k) => k.id).filter((k) => base.includes(k) || counts[k] > 0);
}

function isInboxKind(raw: string | undefined): raw is InboxKind {
  return (
    raw === 'request' ||
    raw === 'budget' ||
    raw === 'spend' ||
    raw === 'security' ||
    raw === 'access'
  );
}

function useIsDesktop(): boolean {
  const [desktop, setDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = () => setDesktop(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return desktop;
}

export function InboxPage() {
  const { route, setParams } = useRoute();
  const { access, capabilities, role, refreshInbox, reloadTree } = useSession();
  const isDesktop = useIsDesktop();

  const currency: DisplayCurrency = capabilities.displayCurrency ?? 'USD';
  const exchangeRateToUsd = capabilities.exchangeRateToUsd ?? 1;

  const activeKind: InboxKind | null = isInboxKind(route.params.kind) ? route.params.kind : null;
  const urlItemId = route.params.item ?? null;

  const [page, setPage] = useState(1);
  const [list, setList] = useState<InboxResponse | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [listReloadKey, setListReloadKey] = useState(0);

  const [detail, setDetail] = useState<InboxItemDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailReloadKey, setDetailReloadKey] = useState(0);

  // Reset to page 1 when switching kind filter
  useEffect(() => {
    setPage(1);
  }, [activeKind]);

  // Load inbox list once per (kind, page)
  useEffect(() => {
    const ctrl = new AbortController();
    setListLoading(true);
    setListError(null);
    getInbox(
      {
        kind: activeKind ?? undefined,
        page,
        pageSize: PAGE_SIZE,
      },
      ctrl.signal,
    )
      .then((res) => setList(res))
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setListError(err instanceof Error ? err.message : 'Inbox could not be loaded.');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setListLoading(false);
      });
    return () => ctrl.abort();
  }, [activeKind, page, listReloadKey]);

  const items = list?.items ?? [];

  // Desktop defaults to showing the first item in the reading pane without mutating the URL.
  // Mobile shows the list first when no `?item=` is in the URL.
  const selectedId: string | null = useMemo(() => {
    if (urlItemId) return urlItemId;
    if (isDesktop && items.length > 0) return items[0].id;
    return null;
  }, [urlItemId, isDesktop, items]);

  // Load reading pane detail once per selected item
  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    const ctrl = new AbortController();
    setDetailLoading(true);
    setDetailError(null);
    getInboxItem(selectedId, ctrl.signal)
      .then((res) => setDetail(res))
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setDetail(null);
        setDetailError(err instanceof Error ? err.message : 'Item details could not be loaded.');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setDetailLoading(false);
      });
    return () => ctrl.abort();
  }, [selectedId, detailReloadKey]);

  const handleSelectItem = useCallback(
    (id: string) => {
      setParams({ item: id }, { replace: false });
    },
    [setParams],
  );

  const handleBackMobile = useCallback(() => {
    setParams({ item: undefined }, { replace: false });
  }, [setParams]);

  const handleActionCompleted = useCallback(
    (opts: { reloadTree?: boolean }) => {
      // Advance to the next item in the current list if one exists.
      const idx = selectedId ? items.findIndex((it) => it.id === selectedId) : -1;
      const nextItem =
        idx >= 0 ? (items[idx + 1] ?? items[idx - 1] ?? null) : (items[0] ?? null);
      if (nextItem && nextItem.id !== selectedId) {
        setParams({ item: nextItem.id }, { replace: true });
      } else {
        setParams({ item: undefined }, { replace: true });
      }
      setDetail(null);
      setListReloadKey((k) => k + 1);
      refreshInbox();
      if (opts.reloadTree) void reloadTree();
    },
    [items, refreshInbox, reloadTree, selectedId, setParams],
  );

  const visibleKinds = useMemo(
    () => visibleKindsForRole(role, list?.counts ?? null),
    [role, list?.counts],
  );

  const unavailableLabels = useMemo(
    () => (list?.unavailable ?? []).map((k) => KIND_LABELS[k]),
    [list?.unavailable],
  );

  const showMobileDetail = !isDesktop && Boolean(urlItemId);

  return (
    <div className="space-y-6" data-testid="inbox-page">
      <PageHeader title="Inbox" />

      {/* Kind filter tabs with live counts */}
      <nav
        aria-label="Inbox filters"
        className="no-scrollbar flex gap-6 overflow-x-auto border-b border-line"
      >
        <Link
          to={{ page: 'inbox' }}
          aria-current={activeKind === null ? 'page' : undefined}
          className={cn(
            '-mb-px shrink-0 rounded-t border-b-2 pt-2 pb-2.5 sm:pt-1 text-body font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
            activeKind === null
              ? 'border-plot text-ink'
              : 'border-transparent text-mid hover:border-line-strong hover:text-ink',
          )}
        >
          All
          {list ? (
            <span className="ml-1.5 font-mono-tabular text-muted">
              {list.counts.all.toLocaleString('en-US')}
            </span>
          ) : null}
        </Link>

        {visibleKinds.map((kind) => {
          const active = activeKind === kind;
          const count = list?.counts[kind];
          return (
            <Link
              key={kind}
              to={{ page: 'inbox', params: { kind } }}
              aria-current={active ? 'page' : undefined}
              className={cn(
                '-mb-px shrink-0 rounded-t border-b-2 pt-2 pb-2.5 sm:pt-1 text-body font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                active
                  ? 'border-plot text-ink'
                  : 'border-transparent text-mid hover:border-line-strong hover:text-ink',
              )}
            >
              {KIND_LABELS[kind]}
              {count !== undefined ? (
                <span className="ml-1.5 font-mono-tabular text-muted">
                  {count.toLocaleString('en-US')}
                </span>
              ) : null}
            </Link>
          );
        })}
      </nav>

      {/* Partial source failure notice */}
      {unavailableLabels.length > 0 ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-card px-3.5 py-2.5 text-small text-mid shadow-[var(--shadow-ledger)]"
        >
          <span>
            Could not load {unavailableLabels.join(', ')} right now. Other waiting items are shown
            below.
          </span>
          <button
            type="button"
            onClick={() => setListReloadKey((k) => k + 1)}
            className="ledger-btn-secondary"
          >
            Try again
          </button>
        </div>
      ) : null}

      {/* Main master-detail body */}
      {listLoading && !list ? (
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
          <div className="space-y-3 lg:col-span-5">
            {[0, 1, 2, 3, 4].map((i) => (
              <Skeleton key={i} className="h-16 w-full" />
            ))}
          </div>
          <div className="hidden space-y-4 lg:col-span-7 lg:block">
            <Skeleton className="h-7 w-2/3" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-32 w-full" />
          </div>
        </div>
      ) : listError && !list ? (
        <LoadError
          what="Inbox"
          detail={listError}
          onRetry={() => setListReloadKey((k) => k + 1)}
        />
      ) : items.length === 0 && !urlItemId ? (
        <EmptyNote
          title="Nothing is waiting for you"
          body={
            activeKind
              ? `No open ${KIND_LABELS[activeKind].toLowerCase()} items right now.`
              : 'Requests for more budget, limit alerts, unusual spend, security findings, and access tasks appear here when they need a decision.'
          }
          action={
            activeKind && (list?.counts.all ?? 0) > 0 ? (
              <Link to={{ page: 'inbox' }} className={`${linkClass} text-body`}>
                Show all {list?.counts.all} waiting items
              </Link>
            ) : null
          }
        />
      ) : (
        <div className="grid grid-cols-1 items-start rounded-xl border border-line bg-card shadow-[var(--shadow-ledger)] lg:grid-cols-12 lg:divide-x lg:divide-line">
          {/* Left column: item list (hidden on mobile while viewing an item's detail) */}
          <div className={cn('min-w-0 p-4 lg:col-span-5', showMobileDetail && 'hidden lg:block')}>
            {items.length > 0 ? (
              <InboxList
                items={items}
                selectedId={selectedId}
                onSelect={handleSelectItem}
                page={list?.page ?? 1}
                totalPages={list?.totalPages ?? 1}
                total={list?.total ?? items.length}
                onPageChange={(next) => setPage(next)}
              />
            ) : (
              <EmptyNote
                title="Nothing is waiting in this filter"
                body="The item you opened may have been closed or belongs to another filter."
                action={
                  <Link to={{ page: 'inbox' }} className={`${linkClass} text-body`}>
                    Show all waiting items
                  </Link>
                }
              />
            )}
          </div>

          {/* Right column: reading pane (shown on desktop, or on mobile when `?item=` is selected) */}
          <div className={cn('min-w-0 p-6 lg:sticky lg:top-8 lg:col-span-7', !showMobileDetail && 'hidden lg:block')}>
            {selectedId ? (
              <InboxDetailPane
                detail={detail}
                loading={detailLoading}
                error={detailError}
                onRetry={() => setDetailReloadKey((k) => k + 1)}
                onBackMobile={showMobileDetail ? handleBackMobile : undefined}
                onCompleted={handleActionCompleted}
                currency={currency}
                exchangeRateToUsd={exchangeRateToUsd}
              />
            ) : null}
          </div>
        </div>
      )}

      {/* Footer link to Audit log */}
      {canOpenPage('audit', access) ? (
        <footer className="border-t border-line pt-4">
          <Link to={{ page: 'audit' }} className={`${linkClass} text-body`}>
            View closed items in Audit log
          </Link>
        </footer>
      ) : null}
    </div>
  );
}
