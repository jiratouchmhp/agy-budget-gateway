import { useEffect, useRef } from 'react';
import { Menu, Search, X } from 'lucide-react';
import { usePortalLocale } from '../i18n/portalCopy';
import { useRoute } from '../router';
import { Link } from '../router';
import { MENU, PAGES, canOpenPage, type PageId } from '../routes';
import { useSession } from '../session';
import { cn } from '../utils/cn';
import { getSearchShortcutLabel } from '../utils/overlay';
import { AccountMenu } from './AccountMenu';
import { BrandMark } from './auth/AuthShell';
import { PAGE_ICONS } from './pageIcons';
import { SidebarBudget } from './SidebarBudget';
import { useClosingCopy, useSlider } from './ui/motion';

const DRAWER_FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface ShellActions {
  onSignOut: () => void;
  signingOut: boolean;
}

function Brand({ to }: { to: PageId }) {
  return (
    <Link to={{ page: to }} className="flex min-w-0 items-center rounded-md">
      <BrandMark size={22} hideNameOnMobile={false} compact />
    </Link>
  );
}

function CountPill({ value, label }: { value: number; label: string }) {
  return (
    <span className="preline-badge-count" aria-label={label}>
      {value > 99 ? '99+' : value}
    </span>
  );
}

function MenuLink({ page, onNavigate }: { page: PageId; onNavigate?: () => void }) {
  const { route } = useRoute();
  const { inboxCounts, health } = useSession();
  const active = route.page === page;
  const waiting = page === 'inbox' ? (inboxCounts?.all ?? 0) : 0;
  const unhealthy = page === 'health' && health !== null && health.status !== 'ok';
  const Icon = PAGE_ICONS[page];

  return (
    <Link
      to={{ page }}
      id={`nav-${page}`}
      data-testid={`nav-${page}`}
      onClick={onNavigate}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'group relative z-[1] flex min-h-10 items-center justify-between gap-2 rounded-[9px] px-2.5 text-body font-medium transition-colors focus-visible:-outline-offset-2 active:bg-well lg:h-8 lg:min-h-0',
        active ? 'text-plot active:bg-transparent' : 'text-mid hover:bg-well/70 hover:text-secondary-ink',
      )}
    >
      <span className="flex min-w-0 items-center gap-2.5">
        <Icon
          className={cn(
            'size-[17px] shrink-0 transition-colors',
            active ? 'text-plot' : 'text-muted group-hover:text-secondary-ink',
          )}
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <span className="truncate" title={PAGES[page].label}>{PAGES[page].label}</span>
      </span>
      {waiting > 0 ? <CountPill value={waiting} label={`${waiting} waiting`} /> : null}
      {unhealthy ? (
        <span className="flex items-center gap-1.5 text-caption font-medium text-warn">
          <span aria-hidden="true" data-live="" className="anim-ring size-2 rounded-full bg-warn-fill" />
          Check
        </span>
      ) : null}
    </Link>
  );
}

function SidebarBody({
  onNavigate,
  onOpenSearch,
  onSignOut,
  signingOut,
}: ShellActions & { onNavigate?: () => void; onOpenSearch: () => void }) {
  const { access } = useSession();
  const { route } = useRoute();
  // The soft blue mark slides from the page you leave to the page you open.
  const { ref, box } = useSlider<HTMLDivElement>('[aria-current="page"]', route.page);
  return (
    <>
      <div className="px-3 pt-3">
        <button
          type="button"
          id="btn-global-search"
          data-testid="btn-global-search"
          onClick={() => {
            onNavigate?.();
            onOpenSearch();
          }}
          className="ledger-btn-secondary w-full !justify-start !gap-2 !text-muted hover:!text-ink"
        >
          <Search className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
          <span className="flex-1 text-left">Search</span>
          <kbd className="rounded-[5px] border border-line px-[5px] text-caption leading-[18px]">{getSearchShortcutLabel()}</kbd>
        </button>
      </div>

      <nav aria-label="Main menu" className="flex flex-1 flex-col overflow-y-auto">
        <div ref={ref} className="relative flex min-h-full flex-col p-3">
          {box ? (
            <span
              aria-hidden="true"
              style={{ top: box.top, left: box.left, width: box.width, height: box.height }}
              className="absolute rounded-[9px] bg-accent-subtle shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--plot)_14%,transparent)] transition-[top,height] duration-[280ms] ease-smooth"
            />
          ) : null}
          <div>
            {MENU.map((group) => {
              const pages = group.pages.filter((p) => canOpenPage(p, access));
              if (pages.length === 0) return null;
              return (
                <div key={group.label ?? 'top'}>
                  {group.label ? (
                    <p className="px-2.5 pt-[9px] pb-[3px] text-caption leading-5 font-medium text-muted">{group.label}</p>
                  ) : null}
                  <ul>
                    {pages.map((page) => (
                      <li key={page}>
                        <MenuLink page={page} onNavigate={onNavigate} />
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
          <div className="mt-auto">
            <div className="mt-2 border-t border-line/70 pt-2">
              <p className="px-2.5 pb-[3px] text-caption leading-5 font-medium text-muted">
                Personal
              </p>
              <ul>
                <li>
                  <MenuLink page="me" onNavigate={onNavigate} />
                </li>
                <li>
                  <MenuLink page="connect" onNavigate={onNavigate} />
                </li>
              </ul>
            </div>
          </div>
        </div>
      </nav>

      <SidebarBudget onNavigate={onNavigate} />
      <div className="border-t border-line p-1.5">
        <AccountMenu onSignOut={onSignOut} signingOut={signingOut} placement="top" />
      </div>
    </>
  );
}

/** The console menu. A fixed column on wide screens, a drawer on small ones. */
export function Sidebar({
  mobileOpen,
  onCloseMobile,
  onOpenSearch,
  onSignOut,
  signingOut,
}: ShellActions & { mobileOpen: boolean; onCloseMobile: () => void; onOpenSearch: () => void }) {
  return (
    <>
      <aside className="sticky top-0 z-30 hidden h-screen w-[236px] shrink-0 flex-col border-r border-line bg-card lg:flex">
        <div className="flex h-[58px] shrink-0 items-center border-b border-line px-4">
          <Brand to="home" />
        </div>
        <SidebarBody onOpenSearch={onOpenSearch} onSignOut={onSignOut} signingOut={signingOut} />
      </aside>

      {mobileOpen ? (
        <MobileMenu
          onClose={onCloseMobile}
          onOpenSearch={onOpenSearch}
          onSignOut={onSignOut}
          signingOut={signingOut}
        />
      ) : null}
    </>
  );
}

function MobileMenu({
  onClose,
  onOpenSearch,
  onSignOut,
  signingOut,
}: ShellActions & { onClose: () => void; onOpenSearch: () => void }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useClosingCopy(rootRef);

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const panel = drawerRef.current;
    panel?.querySelector<HTMLElement>('button[aria-label="Close menu"]')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeRef.current();
        return;
      }
      if (e.key === 'Tab' && panel) {
        const stops = Array.from(panel.querySelectorAll<HTMLElement>(DRAWER_FOCUSABLE)).filter(
          (el) => el.offsetParent !== null,
        );
        const first = stops[0];
        const last = stops[stops.length - 1];
        if (!first || !last) return;
        if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      before?.focus?.();
    };
  }, []);

  return (
    <div ref={rootRef} className="fixed inset-0 z-50 flex lg:hidden" role="dialog" aria-modal="true" aria-label="Main menu">
      <div aria-hidden="true" className="anim-scrim fixed inset-0 bg-scrim" onClick={onClose} />
      <aside
        ref={drawerRef}
        tabIndex={-1}
        className="anim-drawer-left relative z-10 flex h-full w-[280px] max-w-[85vw] flex-col border-r border-line bg-card shadow-[var(--shadow-popover)] focus:outline-none"
      >
        <div className="flex h-[58px] shrink-0 items-center justify-between gap-2 border-b border-line pr-3 pl-[18px]">
          <Brand to="home" />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close menu"
            className="grid size-10 shrink-0 place-items-center rounded-lg text-mid transition-colors hover:bg-well hover:text-ink"
          >
            <X className="size-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
        <SidebarBody onNavigate={onClose} onOpenSearch={onOpenSearch} onSignOut={onSignOut} signingOut={signingOut} />
      </aside>
    </div>
  );
}

/**
 * On small screens this holds the menu button. People without console access see it on every screen,
 * because they have one page and do not need a menu beside it.
 */
export function MobileTopBar({
  hasMenu,
  onOpenMenu,
  onSignOut,
  signingOut,
}: ShellActions & { hasMenu: boolean; onOpenMenu: () => void }) {
  const { route } = useRoute();
  const { inboxCounts } = useSession();
  const shouldLocalizePortal = !hasMenu && (route.page === 'me' || route.page === 'connect');
  const { locale, copy } = usePortalLocale({
    syncDocumentLang: false,
    loadThai: shouldLocalizePortal,
  });
  const waiting = inboxCounts?.all ?? 0;
  const localizePortalNav = shouldLocalizePortal && locale === 'th';
  const portalNavLabel = (page: 'me' | 'connect') =>
    localizePortalNav
      ? page === 'me'
        ? copy.portal.pageTitle
        : copy.portal.connectPageTitle
      : PAGES[page].label;
  return (
    <header
      data-testid="top-bar"
      className={cn(
        'sticky top-0 z-30 flex h-14 items-center justify-between gap-3 border-b border-line bg-card px-4 sm:px-8',
        hasMenu && 'lg:hidden',
      )}
    >
      <div className="flex min-w-0 items-center gap-2 sm:gap-4">
        {hasMenu ? (
          <button
            type="button"
            id="mobile-menu-open"
            data-testid="mobile-menu-open"
            onClick={onOpenMenu}
            aria-label="Open menu"
            className="-ml-2 grid size-10 place-items-center rounded-lg text-mid hover:bg-well hover:text-ink"
          >
            <Menu className="size-5" strokeWidth={1.75} aria-hidden="true" />
          </button>
        ) : null}
        <Brand to={hasMenu ? 'home' : 'me'} />
        {!hasMenu ? (
          <nav
            aria-label={localizePortalNav ? 'ส่วนตัว' : 'Personal'}
            data-testid="developer-top-nav"
            className="flex shrink-0 items-center gap-1 rounded-xl bg-well p-1"
          >
            {(['me', 'connect'] as const).map((page) => {
              const active = route.page === page;
              const Icon = PAGE_ICONS[page];
              return (
                <Link
                  key={page}
                  to={{ page }}
                  id={`top-nav-${page}`}
                  data-testid={`top-nav-${page}`}
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2.5 py-1 text-small font-medium whitespace-nowrap transition-colors sm:px-3',
                    active
                      ? 'bg-card text-plot shadow-[var(--shadow-ledger)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  <Icon className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                  <span>{portalNavLabel(page)}</span>
                </Link>
              );
            })}
          </nav>
        ) : null}
      </div>
      {hasMenu ? (
        waiting > 0 ? (
          <Link
            to={{ page: 'inbox' }}
            className="flex min-h-10 items-center gap-1.5 rounded px-2 text-body font-medium text-ink"
          >
            Inbox <CountPill value={waiting} label={`${waiting} waiting`} />
          </Link>
        ) : null
      ) : (
        <AccountMenu onSignOut={onSignOut} signingOut={signingOut} placement="bottom" />
      )}
    </header>
  );
}
