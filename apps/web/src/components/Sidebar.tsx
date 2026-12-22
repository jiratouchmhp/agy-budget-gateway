import { useEffect, useRef } from 'react';
import {
  Activity,
  Cpu,
  DollarSign,
  FileSpreadsheet,
  Gauge,
  Home,
  Inbox,
  KeyRound,
  Menu,
  ScrollText,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  Users,
  Wallet,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useRoute } from '../router';
import { Link } from '../router';
import { MENU, PAGES, canOpenPage, type PageId } from '../routes';
import { useSession } from '../session';
import { cn } from '../utils/cn';
import { AccountMenu } from './AccountMenu';
import { AntigravityLogo } from './icons/BrandIcons';

const PAGE_ICONS: Record<PageId, LucideIcon> = {
  home: Home,
  inbox: Inbox,
  costs: DollarSign,
  savings: Sparkles,
  adoption: TrendingUp,
  chargeback: FileSpreadsheet,
  budgets: Wallet,
  people: Users,
  models: Cpu,
  guardrails: ShieldCheck,
  access: KeyRound,
  audit: ScrollText,
  health: Activity,
  settings: Settings,
  me: Gauge,
};

const DRAWER_FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface ShellActions {
  onSignOut: () => void;
  signingOut: boolean;
}

function Brand({ to }: { to: PageId }) {
  return (
    <Link
      to={{ page: to }}
      className="flex min-w-0 items-center gap-2.5 rounded-md text-lead font-semibold tracking-[-0.02em] text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
    >
      <AntigravityLogo size={22} className="shrink-0" />
      <span className="truncate">
        Antigravity <span className="font-medium text-muted">FinOps</span>
      </span>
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
        'flex min-h-10 lg:min-h-0 lg:h-[34px] items-center justify-between gap-2 rounded-lg px-2.5 text-body font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
        active ? 'bg-well text-ink' : 'text-mid hover:bg-well/60 hover:text-ink',
      )}
    >
      <span className="flex min-w-0 items-center gap-2.5">
        <Icon
          className={cn('size-4 shrink-0', active ? 'text-ink' : 'text-muted')}
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <span className="truncate" title={PAGES[page].label}>{PAGES[page].label}</span>
      </span>
      {waiting > 0 ? <CountPill value={waiting} label={`${waiting} waiting`} /> : null}
      {unhealthy ? (
        <span className="flex items-center gap-1.5 text-caption text-status-alert">
          <span aria-hidden="true" className="size-1.5 rounded-full bg-status-alert" />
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
  return (
    <>
      <div className="px-3 pt-4">
        <button
          type="button"
          id="btn-global-search"
          data-testid="btn-global-search"
          onClick={() => {
            onNavigate?.();
            onOpenSearch();
          }}
          className="flex min-h-10 lg:min-h-0 lg:h-9 w-full items-center gap-2 rounded-lg border border-line px-2.5 text-body text-muted transition-colors hover:border-line-strong hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
        >
          <Search className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
          <span className="flex-1 text-left">Search</span>
          <kbd className="text-caption">⌘K</kbd>
        </button>
      </div>

      <nav aria-label="Main menu" className="flex-1 overflow-y-auto px-3 py-3">
        {MENU.map((group) => {
          const pages = group.pages.filter((p) => canOpenPage(p, access));
          if (pages.length === 0) return null;
          return (
            <div key={group.label ?? 'top'} className={group.label ? 'pt-4' : undefined}>
              {group.label ? (
                <p className="px-2.5 pb-1.5 text-caption font-medium text-muted">{group.label}</p>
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
      </nav>

      <div className="border-t border-line px-3 py-3">
        <MenuLink page="me" onNavigate={onNavigate} />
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
  const drawerRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!mobileOpen) return;
    const before = document.activeElement as HTMLElement | null;
    const panel = drawerRef.current;
    panel?.querySelector<HTMLElement>('button[aria-label="Close menu"]')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseMobile();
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
  }, [mobileOpen, onCloseMobile]);

  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:bg-card focus:px-3 focus:py-2 focus:text-body focus:shadow-[var(--shadow-popover)]"
      >
        Skip to content
      </a>
      <aside className="sticky top-0 hidden h-screen w-[236px] shrink-0 flex-col border-r border-line bg-card lg:flex">
        <div className="flex h-[59px] shrink-0 items-center border-b border-line px-5">
          <Brand to="home" />
        </div>
        <SidebarBody onOpenSearch={onOpenSearch} onSignOut={onSignOut} signingOut={signingOut} />
      </aside>

      {mobileOpen ? (
        <div className="fixed inset-0 z-50 flex lg:hidden" role="dialog" aria-modal="true" aria-label="Main menu">
          <div aria-hidden="true" className="fixed inset-0 bg-slate-950/35 dark:bg-black/60" onClick={onCloseMobile} />
          <aside
            ref={drawerRef}
            tabIndex={-1}
            className="relative z-10 flex h-full w-[280px] max-w-[85vw] flex-col border-r border-line bg-card shadow-[var(--shadow-popover)] focus:outline-none"
          >
            <div className="flex h-[59px] shrink-0 items-center justify-between border-b border-line px-5">
              <Brand to="home" />
              <button
                type="button"
                onClick={onCloseMobile}
                aria-label="Close menu"
                className="grid size-10 place-items-center rounded-lg text-mid hover:bg-well hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
              >
                <X className="size-4" strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
            <SidebarBody
              onNavigate={onCloseMobile}
              onOpenSearch={onOpenSearch}
              onSignOut={onSignOut}
              signingOut={signingOut}
            />
          </aside>
        </div>
      ) : null}
    </>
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
  const { inboxCounts } = useSession();
  const waiting = inboxCounts?.all ?? 0;
  return (
    <header
      data-testid="top-bar"
      className={cn(
        'sticky top-0 z-30 flex h-14 items-center justify-between gap-3 border-b border-line bg-card px-4 sm:px-8',
        hasMenu && 'lg:hidden',
      )}
    >
      <div className="flex items-center gap-2">
        {hasMenu ? (
          <button
            type="button"
            id="mobile-menu-open"
            data-testid="mobile-menu-open"
            onClick={onOpenMenu}
            aria-label="Open menu"
            className="-ml-2 grid size-10 place-items-center rounded-lg text-mid hover:bg-well hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            <Menu className="size-5" strokeWidth={1.75} aria-hidden="true" />
          </button>
        ) : null}
        <Brand to={hasMenu ? 'home' : 'me'} />
      </div>
      {hasMenu ? (
        waiting > 0 ? (
          <Link
            to={{ page: 'inbox' }}
            className="flex min-h-10 items-center gap-1.5 rounded px-2 text-body font-medium text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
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
