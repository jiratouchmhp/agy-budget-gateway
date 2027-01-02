import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { isModelVisibleToUser, type ModelCatalogEntry, type PaginatedUsersResponse } from '@agy/shared';
import { Search, X } from 'lucide-react';
import { getModels, getPaginatedUsers } from '../api/client';
import { useRouter } from '../router';
import { MENU, PAGES, allowedViews, canOpenPage, type PageId, type RouteInput } from '../routes';
import { useSession } from '../session';
import { cn } from '../utils/cn';
import { formatProviderLabel, formatSpendPrecise } from '../utils/format';
import { getSearchShortcutLabel, isMacPlatform, lockBodyScroll, trapFocusTab } from '../utils/overlay';
import { PAGE_ICONS } from './pageIcons';
import { IconTile } from './ui/Chip';
import { colorFor } from './ui/colors';
import { Face, VendorMark } from './ui/Face';
import { useClosingCopy } from './ui/motion';
import { rememberScopedPerson } from './ui/ScopeBar';

interface Result {
  id: string;
  title: string;
  detail: string;
  aside?: string;
  mark: ReactNode;
  to: RouteInput;
  onSelect?: () => void;
}

interface ResultGroup {
  label: string;
  results: Result[];
}

const MAX_PER_GROUP = 6;

/** Words people may type that are not in a page's name, including the names used before this release. */
const PAGE_WORDS: Partial<Record<string, string>> = {
  home: 'dashboard overview forecast',
  inbox: 'approvals top-ups alerts anomalies requests',
  costs: 'usage spend analytics tokens',
  'costs/people': 'by person top spenders individual usage',
  'costs/deep-dive': 'sessions attribution diagnostics anomalies bursts repositories',
  'costs/requests': 'ledger finops log trace',
  'costs/tools': 'tool mcp logs errors schema retry',
  savings: 'efficiency waste cache recommendations opportunities',
  'savings/plan': 'what-if simulator scenario planner',
  adoption: 'active users value roi engagement',
  'adoption/tools': 'tools agents clients editors languages',
  chargeback: 'showback focus export invoice cost center monthly close reconciliation',
  'chargeback/contracts': 'commitments discounts rate cards agreements',
  'chargeback/history': 'digests slack teams historical statements vendor',
  budgets: 'caps limits pools allowances defaults runway rebalance',
  'budgets/users': 'user caps personal limits near limit overrides bulk',
  'budgets/policies': 'policies thresholds enforcement approvals anomaly alerts',
  'budgets/requests': 'top-up requests budget approvals history',
  models: 'catalog pricing gemini claude',
  'models/garden': 'vertex model garden maas managed',
  'models/routing': 'fallbacks downgrade routing',
  'models/analytics': 'performance usage latency frontier spend migration',
  'models/evaluations': 'benchmark hallucination coding eval compare models expert agent',
  'models/credentials': 'vault provider key secret vpc cidr',
  guardrails: 'safety policies',
  'guardrails/protection': 'model armor prompt protection safety pii masking',
  'guardrails/tools': 'tools mcp allowlist blocklist rate limits rpm tpm concurrency',
  'guardrails/simulator': 'console policy simulator test playground masking',
  organization: 'units teams hierarchy structure cost center business unit managers',
  people: 'users directory engineers members lifecycle offboarding sign-in conflicts',
  access: 'identity permissions',
  'access/sources': 'sso sign-in idp okta entra saml scim',
  'access/devices': 'devices workstations virtual keys',
  'access/automation': 'workloads wif ci cd service account api token automation',
  'access/reviews': 'certification',
  audit: 'logs history',
  'audit/security': 'soc prompt findings security logs',
  'audit/changes': 'admin changes activity history',
  'audit/alerts': 'alerts history anomalies',
  health: 'status operations uptime latency',
  settings: 'timezone currency fiscal general',
  'settings/notifications': 'slack teams email webhook',
  'settings/workstations': 'workstations extension vsix mdm auto-update device broker mtls refresh token distribution github copilot claude code codex terminal agent approved tools',
  'settings/data': 'usage data retention export',
  me: 'my usage personal budget spend quota',
  connect: 'connect tools install setup extension vsix ide vscode antigravity cli devices github copilot claude code codex terminal agent',
};

function unitMark(id: string): ReactNode {
  return (
    <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-well">
      <span style={{ background: colorFor('unit', id) }} className="size-[9px] rounded-[3px]" />
    </span>
  );
}

/** Find a page, person, team or model. People are searched on the server, so any directory size works. */
export function CommandSearchModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  return open ? createPortal(<SearchPanel onClose={onClose} />, document.body) : null;
}

function SearchPanel({ onClose }: { onClose: () => void }) {
  const { navigate } = useRouter();
  const { access, can, role, teamId, tree } = useSession();
  const [query, setQuery] = useState('');
  const [people, setPeople] = useState<PaginatedUsersResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [selected, setSelected] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const listId = useId();
  const q = query.trim().toLowerCase();
  const shortcutLabel = getSearchShortcutLabel();

  useClosingCopy(rootRef);
  const canSearchPeople = canOpenPage('people', access);

  useEffect(() => {
    const unlockScroll = lockBodyScroll();
    const before =
      typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    inputRef.current?.focus?.();

    const handleDialogKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab') {
        trapFocusTab(e, dialogRef.current);
      }
    };
    document.addEventListener('keydown', handleDialogKey);

    const ctrl = new AbortController();
    if (canOpenPage('models', access)) {
      getModels({ signal: ctrl.signal })
        .then((res) => {
          if (!ctrl.signal.aborted) setModels(res);
        })
        .catch(() => {
          if (!ctrl.signal.aborted) setModels([]);
        });
    } else {
      setModels([]);
    }
    return () => {
      ctrl.abort();
      document.removeEventListener('keydown', handleDialogKey);
      unlockScroll();
      before?.focus?.();
    };
  }, [access]);

  useEffect(() => {
    if (!canSearchPeople || q.length < 2) {
      setPeople(null);
      setSearching(false);
      return;
    }
    const ctrl = new AbortController();
    setSearching(true);
    const timer = window.setTimeout(() => {
      getPaginatedUsers(
        { q, page: 1, pageSize: MAX_PER_GROUP, sortBy: 'spend_desc' },
        { signal: ctrl.signal },
      )
        .then((res) => {
          if (!ctrl.signal.aborted) setPeople(res);
        })
        .catch(() => {
          if (!ctrl.signal.aborted) setPeople(null);
        })
        .finally(() => {
          if (!ctrl.signal.aborted) setSearching(false);
        });
    }, 180);
    return () => {
      ctrl.abort();
      window.clearTimeout(timer);
    };
  }, [canSearchPeople, q]);

  const groups = useMemo<ResultGroup[]>(() => {
    const has = (...parts: Array<string | null | undefined>) =>
      parts.some((p) => p?.toLowerCase().includes(q));

    const pageIds: PageId[] = [...MENU.flatMap((g) => g.pages), 'me', 'connect'];
    const pages = pageIds
      .filter((p) => canOpenPage(p, access))
      .flatMap<Result>((page) => {
        const spec = PAGES[page];
        const views = allowedViews(page, access);
        const firstAllowed = views[0];
        const mark = <IconTile icon={PAGE_ICONS[page]} tone="plain" size="sm" />;
        const rows: Result[] = [
          {
            id: `page:${page}`,
            title: spec.label,
            detail: '',
            mark,
            to: firstAllowed ? { page, view: firstAllowed.id } : { page },
          },
          ...views
            .filter((v) => v.id !== firstAllowed?.id)
            .map((v) => ({
              id: `page:${page}/${v.id}`,
              title: v.label,
              detail: spec.label,
              mark,
              to: { page, view: v.id },
            })),
        ];
        return q
          ? rows.filter((r) => {
              const key = r.id.slice('page:'.length);
              const isPrimaryRow = key === page;
              return has(
                r.title,
                r.detail,
                PAGE_WORDS[key],
                isPrimaryRow ? firstAllowed?.label : undefined,
                isPrimaryRow && firstAllowed ? PAGE_WORDS[`${page}/${firstAllowed.id}`] : undefined,
              );
            })
          : rows.slice(0, 1);
      });
    if (!q) return [{ label: 'Go to', results: pages }];

    const isTeamManager = role === 'team_manager';
    const units = tree?.organizations.flatMap((o) => o.businessUnits) ?? [];
    const scopes: Result[] = [
      ...(isTeamManager
        ? []
        : units
            .filter((u) => has(u.name, u.costCenter))
            .map((u) => ({
              id: `bu:${u.buId}`,
              title: u.name,
              detail: 'Business unit',
              mark: unitMark(u.buId),
              aside: formatSpendPrecise(u.monthlySpendUsd),
              to: { page: 'costs' as const, params: { scopeType: 'bu', scopeId: u.buId } },
            }))),
      ...units.flatMap((u) =>
        u.teams
          .filter((t) => (!isTeamManager || (Boolean(teamId) && t.teamId === teamId)) && has(t.name))
          .map((t) => ({
            id: `team:${t.teamId}`,
            title: t.name,
            detail: `Team in ${u.name}`,
            mark: unitMark(t.teamId),
            aside: formatSpendPrecise(t.monthlySpendUsd),
            to: { page: 'costs' as const, params: { scopeType: 'team', scopeId: t.teamId } },
          })),
      ),
    ];

    return [
      { label: 'Go to', results: pages.slice(0, MAX_PER_GROUP) },
      {
        label: 'People',
        results: (people?.items ?? []).map((u) => ({
          id: `user:${u.userId}`,
          title: u.displayName,
          detail: `${u.email} · ${u.teamName}`,
          mark: <Face name={u.displayName} size={28} />,
          aside: formatSpendPrecise(u.monthlySpendUsd),
          to: { page: 'costs' as const, params: { scopeType: 'user', scopeId: u.userId } },
          onSelect: () =>
            rememberScopedPerson({
              userId: u.userId,
              displayName: u.displayName,
              email: u.email,
              orgId: u.orgId,
              buId: u.buId,
              buName: u.buName,
              teamId: u.teamId,
              teamName: u.teamName,
            }),
        })),
      },
      {
        label: isTeamManager ? 'Teams' : 'Teams and units',
        results: canSearchPeople ? scopes.slice(0, MAX_PER_GROUP) : [],
      },
      {
        label: 'Models',
        results: canOpenPage('models', access)
          ? models
              .filter((m) =>
                can.canManageModelsAndVault
                  ? true
                  : isModelVisibleToUser(m, { teamId, allowPilot: Boolean(teamId) }),
              )
              .filter((m) => has(m.displayName, m.modelId, formatProviderLabel(m.provider)))
              .slice(0, MAX_PER_GROUP)
              .map((m) => {
                const lifecycle = m.lifecycleStatus ?? 'active';
                const statusBadge = can.canManageModelsAndVault
                  ? lifecycle === 'draft'
                    ? 'Draft'
                    : m.lastLiveTestStatus === 'failed'
                      ? 'Failed'
                      : m.enabled && m.routeSyncStatus === 'drift_missing_in_gateway'
                        ? 'Drifted'
                        : !m.enabled
                          ? 'Off'
                          : lifecycle === 'pilot'
                            ? 'Pilot'
                            : lifecycle === 'deprecated'
                              ? 'Deprecated'
                              : undefined
                  : undefined;
                return {
                  id: `model:${m.modelId}`,
                  title: m.displayName,
                  detail: formatProviderLabel(m.provider),
                  aside: statusBadge,
                  mark: <VendorMark provider={m.provider} />,
                  to: { page: 'models' as const, params: { q: m.modelId } },
                };
              })
          : [],
      },
    ].filter((g) => g.results.length > 0);
  }, [q, access, can.canManageModelsAndVault, role, teamId, tree, people, models, canSearchPeople]);

  const flat = groups.flatMap((g) => g.results);
  const at = Math.min(selected, Math.max(0, flat.length - 1));

  useEffect(() => setSelected(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [at, groups]);

  function choose(result: Result | undefined) {
    if (!result) return;
    result.onSelect?.();
    onClose();
    navigate(result.to);
  }

  function onInputKeyDown(e: KeyboardEvent) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (flat.length > 0) {
        setSelected((at + (e.key === 'ArrowDown' ? 1 : -1) + flat.length) % flat.length);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(flat[at]);
    }
  }

  return (
    <div
      ref={rootRef}
      className="anim-scrim fixed inset-0 z-50 flex items-start justify-center bg-scrim px-4 pt-[10vh]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Search"
        aria-keyshortcuts={isMacPlatform() ? 'Meta+K' : 'Control+K'}
        data-testid="command-search-modal"
        className="anim-pop w-full max-w-xl overflow-hidden rounded-2xl border border-line bg-card shadow-[var(--shadow-floating)]"
      >
        <div className="flex h-13 items-center gap-3 border-b border-line px-4">
          <Search className="size-4 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={flat[at] ? `${listId}-${at}` : undefined}
            aria-label="Search pages, people, teams and models"
            placeholder="Search pages, people, teams and models"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onInputKeyDown}
            className="w-full bg-transparent text-lead text-ink placeholder:text-muted focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close search"
            className="grid size-9 shrink-0 place-items-center rounded-lg text-muted transition-colors hover:bg-well hover:text-ink"
          >
            <X className="size-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>

        <div ref={listRef} id={listId} role="listbox" aria-label="Results" className="max-h-[56vh] overflow-y-auto p-2">
          {groups.map((group) => (
            <div key={group.label} role="group" aria-label={group.label} className="pb-2 last:pb-0">
              <p className="px-2.5 pt-2 pb-1 text-caption font-medium text-muted">{group.label}</p>
              {group.results.map((r) => {
                const index = flat.indexOf(r);
                return (
                  <div
                    key={r.id}
                    id={`${listId}-${index}`}
                    role="option"
                    aria-selected={index === at}
                    onMouseMove={() => index !== at && setSelected(index)}
                    onClick={() => choose(r)}
                    className={cn(
                      'flex cursor-pointer items-center gap-3 rounded-[10px] px-2.5 py-1.5',
                      index === at && 'bg-accent-subtle',
                    )}
                  >
                    <span aria-hidden="true">{r.mark}</span>
                    <span className="min-w-0 flex-1 truncate text-body text-ink" title={r.detail ? `${r.title} · ${r.detail}` : r.title}>
                      {r.title}
                      {r.detail ? <span className="ml-2 text-small text-muted">{r.detail}</span> : null}
                    </span>
                    {r.aside ? (
                      <span className="shrink-0 font-mono-tabular text-small text-mid">{r.aside}</span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ))}
          {flat.length === 0 ? (
            <p className="px-2.5 py-8 text-center text-body text-mid">
              {searching ? 'Searching…' : `Nothing matches “${query.trim()}”.`}
            </p>
          ) : null}
          {people && people.total > people.items.length ? (
            <p className="px-2.5 pt-1 pb-2 text-small text-muted">
              Showing {people.items.length} of {people.total.toLocaleString('en-US')} people. Type more of the
              name to narrow it down.
            </p>
          ) : null}
        </div>
        <p aria-hidden="true" className="hidden items-center gap-4 border-t border-line bg-paper/60 px-4 py-2 text-caption text-muted sm:flex">
          {[
            ['↑↓', 'Move'],
            ['↵', 'Open'],
            ['Esc', 'Close'],
            [shortcutLabel, 'Toggle'],
          ].map(([key, what]) => (
            <span key={key} className="flex items-center gap-1.5">
              <kbd className="rounded-[5px] border border-line bg-card px-[5px] leading-[18px]">{key}</kbd>
              {what}
            </span>
          ))}
        </p>
      </div>
    </div>
  );
}
