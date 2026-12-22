import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { ModelCatalogEntry, PaginatedUsersResponse } from '@agy/shared';
import { Search, X } from 'lucide-react';
import { getModels, getPaginatedUsers } from '../api/client';
import { useRouter } from '../router';
import { MENU, PAGES, allowedViews, canOpenPage, type PageId, type RouteInput } from '../routes';
import { useSession } from '../session';
import { cn } from '../utils/cn';
import { formatProviderLabel, formatSpendPrecise } from '../utils/format';

interface Result {
  id: string;
  title: string;
  detail: string;
  aside?: string;
  to: RouteInput;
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
  'costs/requests': 'ledger finops log trace',
  'costs/tools': 'tool log mcp',
  savings: 'efficiency waste cache recommendations',
  'savings/plan': 'what-if simulator scenario',
  adoption: 'active users value roi',
  chargeback: 'showback focus export invoice cost center period lock rate card',
  budgets: 'caps limits org unit team hierarchy',
  people: 'users directory engineers members',
  models: 'catalog pricing gemini claude',
  'models/credentials': 'vault provider key secret',
  'models/test': 'console simulator playground',
  guardrails: 'model armor fallback downgrade thresholds',
  access: 'identity sso sign-in idp okta entra saml scim',
  'access/keys': 'virtual keys',
  'access/workloads': 'ci cd service account',
  'access/tokens': 'admin api terraform',
  'access/reviews': 'certification',
  audit: 'soc prompt findings security logs',
  health: 'status operations',
  settings: 'timezone currency fiscal',
  'settings/notifications': 'slack teams email webhook telemetry',
  'settings/distribution': 'installer mdm extension',
  'settings/workstations': 'device broker mtls',
};

/** Find a page, person, team or model. People are searched on the server, so any directory size works. */
export function CommandSearchModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { navigate } = useRouter();
  const { access, tree } = useSession();
  const [query, setQuery] = useState('');
  const [people, setPeople] = useState<PaginatedUsersResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const q = query.trim().toLowerCase();

  const canSearchPeople = canOpenPage('costs', access);

  useEffect(() => {
    if (!open) return;
    const before = document.activeElement as HTMLElement | null;
    setQuery('');
    setSelected(0);
    inputRef.current?.focus();
    if (canOpenPage('models', access)) {
      getModels()
        .then(setModels)
        .catch(() => setModels([]));
    } else {
      setModels([]);
    }
    return () => before?.focus?.();
  }, [open, access]);

  useEffect(() => {
    if (!open || !canSearchPeople || q.length < 2) {
      setPeople(null);
      setSearching(false);
      return;
    }
    let current = true;
    setSearching(true);
    const timer = window.setTimeout(() => {
      getPaginatedUsers({ q, page: 1, pageSize: MAX_PER_GROUP, sortBy: 'spend_desc' })
        .then((res) => current && setPeople(res))
        .catch(() => current && setPeople(null))
        .finally(() => current && setSearching(false));
    }, 180);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [open, q]);

  const groups = useMemo<ResultGroup[]>(() => {
    const has = (...parts: Array<string | null | undefined>) =>
      parts.some((p) => p?.toLowerCase().includes(q));

    const pageIds: PageId[] = [...MENU.flatMap((g) => g.pages), 'me'];
    const pages = pageIds
      .filter((p) => canOpenPage(p, access))
      .flatMap<Result>((page) => {
        const spec = PAGES[page];
        const views = allowedViews(page, access);
        const rows: Result[] = [
          { id: `page:${page}`, title: spec.label, detail: '', to: { page } },
          ...views
            .filter((v) => v.id !== spec.views[0]?.id)
            .map((v) => ({
              id: `page:${page}/${v.id}`,
              title: v.label,
              detail: spec.label,
              to: { page, view: v.id },
            })),
        ];
        return q
          ? rows.filter((r) => has(r.title, r.detail, PAGE_WORDS[r.id.slice('page:'.length)]))
          : rows.slice(0, 1);
      });
    if (!q) return [{ label: 'Go to', results: pages }];

    const units = tree?.organizations.flatMap((o) => o.businessUnits) ?? [];
    const scopes: Result[] = [
      ...units
        .filter((u) => has(u.name, u.costCenter))
        .map((u) => ({
          id: `bu:${u.buId}`,
          title: u.name,
          detail: 'Business unit',
          aside: formatSpendPrecise(u.monthlySpendUsd),
          to: { page: 'costs' as const, params: { scopeType: 'bu', scopeId: u.buId } },
        })),
      ...units.flatMap((u) =>
        u.teams
          .filter((t) => has(t.name))
          .map((t) => ({
            id: `team:${t.teamId}`,
            title: t.name,
            detail: `Team in ${u.name}`,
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
          aside: formatSpendPrecise(u.monthlySpendUsd),
          to: { page: 'costs' as const, params: { scopeType: 'user', scopeId: u.userId } },
        })),
      },
      { label: 'Teams and units', results: canSearchPeople ? scopes.slice(0, MAX_PER_GROUP) : [] },
      {
        label: 'Models',
        results: canOpenPage('models', access)
          ? models
              .filter((m) => has(m.displayName, m.modelId, formatProviderLabel(m.provider)))
              .slice(0, MAX_PER_GROUP)
              .map((m) => ({
                id: `model:${m.modelId}`,
                title: m.displayName,
                detail: formatProviderLabel(m.provider),
                to: { page: 'models' as const, params: { q: m.modelId } },
              }))
          : [],
      },
    ].filter((g) => g.results.length > 0);
  }, [q, access, tree, people, models, canSearchPeople]);

  const flat = groups.flatMap((g) => g.results);
  const at = Math.min(selected, Math.max(0, flat.length - 1));

  useEffect(() => setSelected(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [at, groups]);

  if (!open) return null;

  function choose(result: Result | undefined) {
    if (!result) return;
    onClose();
    navigate(result.to);
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (flat.length > 0) {
        setSelected((at + (e.key === 'ArrowDown' ? 1 : -1) + flat.length) % flat.length);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(flat[at]);
    } else if (e.key === 'Tab') {
      // The field is the only stop. Results are reached with the arrow keys.
      e.preventDefault();
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-ink/25 px-4 pt-[10vh] dark:bg-black/60"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Search"
        data-testid="command-search-modal"
        className="w-full max-w-xl overflow-hidden rounded-xl border border-line bg-card shadow-[var(--shadow-floating)]"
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
            onKeyDown={onKeyDown}
            className="w-full bg-transparent text-lead text-ink placeholder:text-muted focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close search"
            className="grid size-9 shrink-0 place-items-center rounded-lg text-muted transition-colors hover:bg-well hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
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
                      'flex cursor-pointer items-baseline justify-between gap-4 rounded-lg px-2.5 py-2',
                      index === at && 'bg-well',
                    )}
                  >
                    <span className="min-w-0 truncate text-body text-ink" title={r.detail ? `${r.title} · ${r.detail}` : r.title}>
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
      </div>
    </div>
  );
}
