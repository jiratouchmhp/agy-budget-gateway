import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { X } from 'lucide-react';
import type { HierarchyTreeResponse, ScopeType, UsageTimeRange } from '@agy/shared';
import { getPaginatedUsers, getPortalMe } from '../../api/client';
import { AsyncScopePicker } from '../AsyncScopePicker';
import { useRoute } from '../../router';
import { ROUTE_PARAMS } from '../../routes';
import { useSession } from '../../session';
import { PeriodPicker } from './PeriodPicker';

export interface ScopedPersonMeta {
  userId: string;
  displayName: string;
  email?: string;
  orgId?: string;
  buId?: string;
  buName?: string;
  teamId?: string;
  teamName?: string;
}

const scopedPersonCache = new Map<string, ScopedPersonMeta>();
const inflightPersonLookups = new Map<string, Promise<void>>();
const failedPersonLookups = new Set<string>();
const scopedPersonListeners = new Set<() => void>();

function notifyScopedPersonListeners(): void {
  for (const fn of scopedPersonListeners) fn();
}

function subscribeScopedPerson(listener: () => void): () => void {
  scopedPersonListeners.add(listener);
  return () => {
    scopedPersonListeners.delete(listener);
  };
}

/** Caches a person's display name and org/unit/team metadata so scope pickers and banners never flash generic fallbacks. */
export function rememberScopedPerson(person: ScopedPersonMeta): void {
  const userId = person.userId.trim();
  const displayName = person.displayName.trim();
  if (!userId || !displayName) return;
  const prev = scopedPersonCache.get(userId);
  const next: ScopedPersonMeta = {
    userId,
    displayName,
    email: person.email?.trim() || prev?.email,
    orgId: person.orgId?.trim() || prev?.orgId,
    buId: person.buId?.trim() || prev?.buId,
    buName: person.buName?.trim() || prev?.buName,
    teamId: person.teamId?.trim() || prev?.teamId,
    teamName: person.teamName?.trim() || prev?.teamName,
  };
  failedPersonLookups.delete(userId);
  if (
    prev &&
    prev.displayName === next.displayName &&
    prev.email === next.email &&
    prev.orgId === next.orgId &&
    prev.buId === next.buId &&
    prev.buName === next.buName &&
    prev.teamId === next.teamId &&
    prev.teamName === next.teamName
  ) {
    return;
  }
  scopedPersonCache.set(userId, next);
  notifyScopedPersonListeners();
}

export function getCachedScopedPerson(userId: string | null | undefined): ScopedPersonMeta | null {
  if (!userId) return null;
  return scopedPersonCache.get(userId) ?? null;
}

export function clearScopedPersonCache(): void {
  scopedPersonCache.clear();
  inflightPersonLookups.clear();
  failedPersonLookups.clear();
  notifyScopedPersonListeners();
}

function resolveHierarchyNames(
  tree: HierarchyTreeResponse | null,
  buId?: string,
  teamId?: string,
): { buName?: string; teamName?: string } {
  if (!tree) return {};
  const units = tree.organizations.flatMap((o) => o.businessUnits);
  const bu = buId ? units.find((u) => u.buId === buId) : undefined;
  const team = teamId ? units.flatMap((u) => u.teams).find((t) => t.teamId === teamId) : undefined;
  return { buName: bu?.name, teamName: team?.name };
}

/** Resolves and caches metadata for a scoped person via lightweight directory/portal lookup when not already cached. */
export function useScopedPerson(userId: string | null | undefined): ScopedPersonMeta | null {
  const { role, tree, whoAmI, userId: sessionUserId } = useSession();
  const cached = useSyncExternalStore(
    subscribeScopedPerson,
    () => getCachedScopedPerson(userId),
    () => getCachedScopedPerson(userId),
  );

  useEffect(() => {
    if (!userId) return;
    const own = whoAmI.user;
    if (own && own.userId === userId) {
      const names = resolveHierarchyNames(tree, own.buId, own.teamId);
      rememberScopedPerson({
        userId: own.userId,
        displayName: own.displayName,
        email: own.email,
        orgId: own.orgId,
        buId: own.buId,
        buName: names.buName,
        teamId: own.teamId,
        teamName: names.teamName,
      });
      return;
    }

    const existing = getCachedScopedPerson(userId);
    if (existing?.email && existing?.teamId) return;
    if (failedPersonLookups.has(userId) || inflightPersonLookups.has(userId)) return;

    const canListUsers = role !== 'developer';
    const canFetchPortalMe =
      role === 'org_admin' || role === 'bu_admin' || role === null || userId === sessionUserId;
    if (!canListUsers && !canFetchPortalMe) return;

    const job = (async () => {
      try {
        if (canListUsers) {
          const res = await getPaginatedUsers({ q: userId, page: 1, pageSize: 10 }).catch(() => null);
          const match = res?.items.find((u) => u.userId === userId);
          if (match) {
            rememberScopedPerson({
              userId: match.userId,
              displayName: match.displayName,
              email: match.email,
              orgId: match.orgId,
              buId: match.buId,
              buName: match.buName,
              teamId: match.teamId,
              teamName: match.teamName,
            });
            return;
          }
        }
        if (canFetchPortalMe) {
          const res = await getPortalMe({ userId }).catch(() => null);
          if (res?.user) {
            const names = resolveHierarchyNames(tree, res.user.buId, res.user.teamId);
            rememberScopedPerson({
              userId: res.user.userId,
              displayName: res.user.displayName,
              email: res.user.email,
              orgId: res.user.orgId,
              buId: res.user.buId,
              buName: names.buName,
              teamId: res.user.teamId,
              teamName: names.teamName,
            });
            return;
          }
        }
        failedPersonLookups.add(userId);
      } finally {
        inflightPersonLookups.delete(userId);
      }
    })();

    inflightPersonLookups.set(userId, job);
  }, [userId, role, tree, whoAmI.user, sessionUserId]);

  return cached;
}

export interface SelectedScope {
  scopeType: ScopeType;
  scopeId: string;
  label: string;
  /** True when the address names no unit, team or person, so this is the widest view the person has. */
  isDefault: boolean;
}

/** The unit, team or person the page is about. Falls back to the widest scope the role may see. */
export function useScope(): SelectedScope | null {
  const { route } = useRoute();
  const { tree, role, buId, teamId, whoAmI } = useSession();
  const { scopeType, scopeId } = route.params;
  const resolvedPerson = useScopedPerson(scopeType === 'user' ? scopeId : null);

  return useMemo(() => {
    const org = tree?.organizations[0];
    if (!tree || !org) return null;
    const units = tree.organizations.flatMap((o) => o.businessUnits);
    const teams = units.flatMap((u) => u.teams);

    const defaultScope: SelectedScope =
      role === 'team_manager' && teamId
        ? {
            scopeType: 'team',
            scopeId: teamId,
            label: teams.find((t) => t.teamId === teamId)?.name ?? 'Your team',
            isDefault: true,
          }
        : role === 'bu_admin' && buId
          ? {
              scopeType: 'bu',
              scopeId: buId,
              label: units.find((u) => u.buId === buId)?.name ?? 'Your business unit',
              isDefault: true,
            }
          : { scopeType: 'org', scopeId: org.orgId, label: org.name, isDefault: true };

    const allowed = ALLOWED_SCOPES[role ?? ''] ?? ['org', 'bu', 'team', 'user'];
    if (scopeType && scopeId && allowed.includes(scopeType as ScopeType)) {
      const label =
        scopeType === 'org'
          ? tree.organizations.find((o) => o.orgId === scopeId)?.name
          : scopeType === 'bu'
            ? units.find((u) => u.buId === scopeId)?.name
            : scopeType === 'team'
              ? teams.find((t) => t.teamId === scopeId)?.name
              : (resolvedPerson?.displayName ??
                (whoAmI.user?.userId === scopeId ? whoAmI.user.displayName : null) ??
                'Person');
      if (label) {
        const isDefault =
          scopeType === defaultScope.scopeType && scopeId === defaultScope.scopeId;
        return { scopeType: scopeType as ScopeType, scopeId, label, isDefault };
      }
    }
    return defaultScope;
  }, [tree, role, buId, teamId, scopeType, scopeId, resolvedPerson?.displayName, whoAmI.user]);
}

const RANGES: ReadonlyArray<{ id: UsageTimeRange; label: string }> = [
  { id: 'mtd', label: 'This month' },
  { id: '1d', label: 'Today' },
  { id: '7d', label: 'Last 7 days' },
  { id: '14d', label: 'Last 14 days' },
  { id: '30d', label: 'Last 30 days' },
  { id: '90d', label: 'Last 90 days' },
  { id: 'qtd', label: 'This quarter' },
  { id: 'ytd', label: 'This year' },
];

const YMD_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export function isValidYmd(value: string | null | undefined): value is string {
  if (!value || !YMD_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function formatCustomRangeLabel(from: string, to: string): string {
  const a = new Date(`${from}T00:00:00Z`);
  const b = new Date(`${to}T00:00:00Z`);
  const nowYear = new Date().getUTCFullYear();
  if (from === to) {
    return a.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: a.getUTCFullYear() !== nowYear ? 'numeric' : undefined,
      timeZone: 'UTC',
    });
  }
  const sameYear = a.getUTCFullYear() === b.getUTCFullYear();
  const showYear = !sameYear || a.getUTCFullYear() !== nowYear;
  const fmtA = a.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: !sameYear ? 'numeric' : undefined,
    timeZone: 'UTC',
  });
  const fmtB = b.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: showYear ? 'numeric' : undefined,
    timeZone: 'UTC',
  });
  return `${fmtA} – ${fmtB}`;
}

export interface SelectedPeriod {
  range: UsageTimeRange;
  /** `YYYY-MM` when a past month is selected. */
  month: string | null;
  /** `YYYY-MM-DD` start date when a custom range is active. */
  from: string | null;
  /** `YYYY-MM-DD` end date when a custom range is active. */
  to: string | null;
  /** True when a custom `from`..`to` date range is active. */
  isCustomRange: boolean;
  label: string;
}

export function monthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

// Keep `?from=YYYY-MM-DD&to=YYYY-MM-DD` synced cleanly even if `ROUTE_PARAMS` does not yet list them.
const ROUTER_SUPPORTS_CUSTOM_DATES =
  (ROUTE_PARAMS as readonly string[]).includes('from') &&
  (ROUTE_PARAMS as readonly string[]).includes('to');

const customRangeListeners = new Set<() => void>();

function notifyCustomRange(): void {
  for (const fn of customRangeListeners) fn();
}

function subscribeCustomRange(listener: () => void): () => void {
  customRangeListeners.add(listener);
  if (typeof window !== 'undefined') {
    window.addEventListener('popstate', listener);
  }
  return () => {
    customRangeListeners.delete(listener);
    if (typeof window !== 'undefined') {
      window.removeEventListener('popstate', listener);
    }
  };
}

function readLocationCustomKey(): string {
  if (typeof window === 'undefined') return '';
  const sp = new URLSearchParams(window.location.search);
  const from = sp.get('from')?.trim() ?? '';
  const to = sp.get('to')?.trim() ?? '';
  return isValidYmd(from) && isValidYmd(to) && from <= to ? `${from}|${to}` : '';
}

function writeCustomRangeToUrl(from: string | null, to: string | null): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if (from && to && isValidYmd(from) && isValidYmd(to) && from <= to) {
    url.searchParams.set('from', from);
    url.searchParams.set('to', to);
  } else {
    url.searchParams.delete('from');
    url.searchParams.delete('to');
  }
  const next = `${url.pathname}${url.search}${url.hash}`;
  if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== next) {
    window.history.replaceState({}, '', next);
  }
  notifyCustomRange();
}

export function resolveSelectedPeriod(
  params: Record<string, string | undefined>,
  fallbackLocationKey = '',
): SelectedPeriod {
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(params.month ?? '') ? params.month! : null;
  if (month) {
    return {
      range: 'mtd',
      month,
      from: null,
      to: null,
      isCustomRange: false,
      label: monthLabel(month),
    };
  }

  const paramFrom = params.from?.trim();
  const paramTo = params.to?.trim();
  const [locFrom, locTo] = fallbackLocationKey ? fallbackLocationKey.split('|') : ['', ''];
  const rawFrom = isValidYmd(paramFrom) ? paramFrom : isValidYmd(locFrom) ? locFrom : null;
  const rawTo = isValidYmd(paramTo) ? paramTo : isValidYmd(locTo) ? locTo : null;

  const explicitPreset = params.range && params.range !== 'custom' ? RANGES.find((r) => r.id === params.range) : undefined;
  if (!explicitPreset && rawFrom && rawTo && rawFrom <= rawTo) {
    return {
      range: 'custom',
      month: null,
      from: rawFrom,
      to: rawTo,
      isCustomRange: true,
      label: formatCustomRangeLabel(rawFrom, rawTo),
    };
  }

  const range = explicitPreset ?? RANGES[0];
  return {
    range: range.id,
    month: null,
    from: null,
    to: null,
    isCustomRange: false,
    label: range.label,
  };
}

export function usePeriod(): SelectedPeriod {
  const { route } = useRoute();
  const locationCustomKey = useSyncExternalStore(
    subscribeCustomRange,
    readLocationCustomKey,
    () => '',
  );
  return resolveSelectedPeriod(route.params as Record<string, string | undefined>, locationCustomKey);
}

function recentMonths(count: number): string[] {
  const now = new Date();
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1 - i, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  });
}

const ALLOWED_SCOPES: Record<string, ScopeType[]> = {
  team_manager: ['team', 'user'],
  bu_admin: ['bu', 'team', 'user'],
};

/** Whose spend, and which period. Both live in the address, so a shared link opens the same view. */
export function ScopePickers({
  periods = 'months',
  scopeLabel,
  align = 'left',
}: {
  /** `months` for pages about a billing month, `all` for pages that also accept rolling/custom ranges, `none` to hide it. */
  periods?: 'months' | 'all' | 'none';
  /** The person's name once the page has loaded it. The address only carries an id. */
  scopeLabel?: string;
  /** Which side of the buttons their panels line up with. */
  align?: 'left' | 'right';
}) {
  const { setParams } = useRoute();
  const { tree, role, teamId } = useSession();
  const scope = useScope();
  const period = usePeriod();
  const months = useMemo(() => recentMonths(12), []);
  // The current month by its name. The server decides which month that is.
  const currentMonth =
    tree?.billingMonth && /^\d{4}-\d{2}$/.test(tree.billingMonth)
      ? monthLabel(tree.billingMonth).split(' ')[0]
      : null;
  const allowCustom = periods === 'all';
  const effectiveCustom = allowCustom && period.isCustomRange;
  const showsNow = period.month === null && !effectiveCustom && (period.range === 'mtd' || !allowCustom);

  useEffect(() => {
    if (
      scope?.scopeType === 'user' &&
      scopeLabel &&
      scopeLabel.trim() &&
      scopeLabel !== 'Person' &&
      scopeLabel !== scope.scopeId
    ) {
      rememberScopedPerson({ userId: scope.scopeId, displayName: scopeLabel });
    }
  }, [scope?.scopeType, scope?.scopeId, scopeLabel]);

  const resolvedUserLabel =
    scope?.scopeType === 'user'
      ? scope.label !== 'Person'
        ? scope.label
        : (scopeLabel ?? scope.label)
      : (scope?.label ?? '');

  return (
    <>
      {scope ? (
        <div className="flex min-w-0 items-center gap-1.5">
          <AsyncScopePicker
            tree={tree}
            value={{
              scopeType: scope.scopeType,
              scopeId: scope.scopeId,
              label: resolvedUserLabel,
            }}
            allowedScopeTypes={ALLOWED_SCOPES[role ?? ''] ?? ['org', 'bu', 'team', 'user']}
            userTeamId={role === 'team_manager' ? teamId : null}
            align={align}
            className="min-w-0"
            onChange={(next) => {
              setParams({ scopeType: next.scopeType, scopeId: next.scopeId }, { replace: false });
              if (!ROUTER_SUPPORTS_CUSTOM_DATES && effectiveCustom && period.from && period.to) {
                writeCustomRangeToUrl(period.from, period.to);
              }
            }}
          />
          {!scope.isDefault ? (
            <button
              type="button"
              id="scope-picker-reset"
              data-testid="scope-picker-reset"
              aria-label="Reset scope"
              title="Reset to default scope"
              onClick={() => {
                setParams({ scopeType: undefined, scopeId: undefined }, { replace: false });
                if (!ROUTER_SUPPORTS_CUSTOM_DATES && effectiveCustom && period.from && period.to) {
                  writeCustomRangeToUrl(period.from, period.to);
                }
              }}
              className="ledger-btn-secondary !gap-1 !px-2.5 text-mid hover:text-ink"
            >
              <X className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              <span className="hidden sm:inline">Reset</span>
            </button>
          ) : null}
        </div>
      ) : (
        <span aria-hidden="true" className="h-[34px] w-44 animate-pulse rounded-[9px] bg-well" />
      )}
      {periods === 'none' ? null : (
        <PeriodPicker
          value={period.month ?? (effectiveCustom ? 'custom' : allowCustom ? period.range : 'mtd')}
          label={showsNow ? (currentMonth ?? 'This month') : period.label}
          ranges={allowCustom ? RANGES : RANGES.slice(0, 1)}
          months={months}
          align={align}
          allowCustomRange={allowCustom}
          customFrom={effectiveCustom ? period.from : null}
          customTo={effectiveCustom ? period.to : null}
          onCustomRangeApply={
            allowCustom
              ? (from, to) => {
                  if (ROUTER_SUPPORTS_CUSTOM_DATES) {
                    setParams(
                      {
                        month: undefined,
                        range: 'custom',
                        from,
                        to,
                      } as unknown as Parameters<typeof setParams>[0],
                      { replace: false },
                    );
                  } else {
                    setParams({ month: undefined, range: 'custom' }, { replace: false });
                    writeCustomRangeToUrl(from, to);
                  }
                }
              : undefined
          }
          onChange={(value) => {
            const isMonth = /^\d{4}-\d{2}$/.test(value);
            if (ROUTER_SUPPORTS_CUSTOM_DATES) {
              setParams(
                {
                  month: isMonth ? value : undefined,
                  range: isMonth || value === 'mtd' ? undefined : value,
                  from: undefined,
                  to: undefined,
                } as unknown as Parameters<typeof setParams>[0],
                { replace: false },
              );
            } else {
              writeCustomRangeToUrl(null, null);
              setParams(
                { month: isMonth ? value : undefined, range: isMonth || value === 'mtd' ? undefined : value },
                { replace: false },
              );
            }
          }}
        />
      )}
    </>
  );
}
