import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  INBOX_KINDS,
  type InboxCounts,
  type InboxItemDetail,
  type InboxKind,
  type InboxResponse,
  type UserRole,
} from '@agy/shared';
import { getInbox, getInboxItem } from '../api/inbox';
import { InboxDetailPane } from '../components/inbox/InboxDetailPane';
import { InboxList } from '../components/inbox/InboxList';
import { InboxSummary } from '../components/inbox/InboxSummary';
import { KIND_LABELS } from '../components/inbox/kinds';
import { Card } from '../components/ui/Card';
import { EmptyArt } from '../components/ui/EmptyArt';
import { LoadError, Skeleton, linkClass } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { Link, useRoute } from '../router';
import { canOpenPage } from '../routes';
import { useSession } from '../session';
import { cn } from '../utils/cn';

const PAGE_SIZE = 8;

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

const isInboxKind = (raw: string | undefined): raw is InboxKind => INBOX_KINDS.some((k) => k.id === raw);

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

/** List and reading pane side by side from a normal laptop width on, one below the other before that. */
const Columns = ({ children }: { children: ReactNode }) => (
  <div className="grid grid-cols-1 items-start gap-[18px] lg:grid-cols-12">{children}</div>
);

export function InboxPage() {
  const { route, setParams } = useRoute();
  const { access, capabilities, role, refreshInbox, reloadTree } = useSession();
  const modelGardenMaasOnly = capabilities.modelGardenMaasOnly !== false;
  const isDesktop = useIsDesktop();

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
      .then((res) => {
        setList(res);
        // The last item of the last page was closed: go back to the page that is now the last one.
        if (res.items.length === 0 && res.page > res.totalPages) setPage(res.totalPages);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setListError(err instanceof Error ? err.message : 'Unable to load inbox.');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setListLoading(false);
      });
    return () => ctrl.abort();
  }, [activeKind, page, listReloadKey]);

  const items = useMemo(
    () =>
      (list?.items ?? []).filter(
        (it) => !modelGardenMaasOnly || !it.id.startsWith('access:credential:'),
      ),
    [list?.items, modelGardenMaasOnly],
  );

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
        setDetailError(err instanceof Error ? err.message : 'Unable to load item details.');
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
      setDetailReloadKey((k) => k + 1);
      refreshInbox();
      if (opts.reloadTree) void reloadTree();
    },
    [items, refreshInbox, reloadTree, selectedId, setParams],
  );

  const handleCleared = useCallback(() => {
    setParams({ item: undefined }, { replace: true });
    setDetail(null);
    setPage(1);
    setListReloadKey((k) => k + 1);
    setDetailReloadKey((k) => k + 1);
    refreshInbox();
  }, [refreshInbox, setParams]);

  const visibleKinds = useMemo(() => visibleKindsForRole(role, list?.counts ?? null), [role, list?.counts]);
  const unavailable = (list?.unavailable ?? []).map((k) => KIND_LABELS[k]);
  const showMobileDetail = !isDesktop && Boolean(urlItemId);
  const updated = list ? new Date(list.generatedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : null;

  const body = () => {
    if (!list) {
      return listError ? (
        <LoadError what="Inbox" detail={listError} onRetry={() => setListReloadKey((k) => k + 1)} />
      ) : (
        <Columns>
          <Card label="Loading" className="lg:col-span-12">
            <Skeleton className="h-[52px] w-full" />
          </Card>
          <Card label="Loading" className="lg:col-span-5">
            <div className="space-y-3">
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <Skeleton key={i} className="h-14 w-full" />
              ))}
            </div>
          </Card>
          <Card label="Loading" className="hidden lg:col-span-7 lg:flex">
            <Skeleton className="h-[430px] w-full" />
          </Card>
        </Columns>
      );
    }
    if (items.length === 0 && !urlItemId && !listLoading) {
      const elsewhere = activeKind !== null && list.counts.all > 0;
      return (
        <Columns>
          {elsewhere ? <InboxSummary list={list} kinds={visibleKinds} active={activeKind} onCleared={handleCleared} /> : null}
          <Card label="No pending items" className="lg:col-span-12">
            <EmptyArt
              scene="done"
              title={elsewhere ? `No open ${KIND_LABELS[activeKind].toLowerCase()} items` : 'No pending items'}
              detail={elsewhere ? undefined : 'Budget requests, limit alerts, spend anomalies, security findings, and access tasks appear here.'}
              action={
                elsewhere ? (
                  <Link to={{ page: 'inbox' }} className={`${linkClass} text-body`}>
                    Show all {list.counts.all}
                  </Link>
                ) : null
              }
            />
          </Card>
        </Columns>
      );
    }
    return (
      <Columns>
        {showMobileDetail ? null : <InboxSummary list={list} kinds={visibleKinds} active={activeKind} onCleared={handleCleared} />}
        <Card flush label="Pending items" className={cn('px-2 py-1.5 lg:col-span-5', showMobileDetail && 'hidden')}>
          {items.length > 0 ? (
            <InboxList
              items={items}
              selectedId={selectedId}
              onSelect={handleSelectItem}
              page={list.page}
              totalPages={list.totalPages}
              total={list.total}
              onPageChange={setPage}
            />
          ) : (
            <EmptyArt
              size="sm"
              scene="done"
              title="No remaining items in this filter"
              action={
                <Link to={{ page: 'inbox' }} className={`${linkClass} text-body`}>
                  Show all
                </Link>
              }
            />
          )}
        </Card>
        {selectedId && (isDesktop || showMobileDetail) ? (
          <Card label="Selected item" className="lg:sticky lg:top-[76px] lg:col-span-7 lg:min-h-[440px]">
            <InboxDetailPane
              detail={detail}
              loading={detailLoading}
              error={detailError}
              onRetry={() => setDetailReloadKey((k) => k + 1)}
              onBackMobile={showMobileDetail ? handleBackMobile : undefined}
              onCompleted={handleActionCompleted}
            />
          </Card>
        ) : null}
      </Columns>
    );
  };

  return (
    <div className="space-y-[18px]" data-testid="inbox-page">
      <PageBar
        title="Inbox"
        note={updated ? `Updated ${updated}` : undefined}
        actions={
          canOpenPage('audit', access) ? (
            <Link to={{ page: 'audit' }} className="ledger-btn-secondary">
              Audit log
            </Link>
          ) : undefined
        }
      />
      {unavailable.length > 0 ? (
        <LoadError
          what={unavailable.join(', ')}
          detail="Other available inbox items are shown below."
          onRetry={() => setListReloadKey((k) => k + 1)}
        />
      ) : null}
      {body()}
    </div>
  );
}
