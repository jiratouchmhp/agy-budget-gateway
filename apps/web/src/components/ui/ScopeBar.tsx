import { useMemo, useSyncExternalStore } from 'react';
import type { ScopeType, UsageTimeRange } from '@agy/shared';
import { AsyncScopePicker } from '../AsyncScopePicker';
import { useRoute } from '../../router';
import { ROUTE_PARAMS } from '../../routes';
import { useSession } from '../../session';
import { PeriodPicker } from './PeriodPicker';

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
  const { tree, role, buId, teamId } = useSession();
  const { scopeType, scopeId } = route.params;

  return useMemo(() => {
    const org = tree?.organizations[0];
    if (!tree || !org) return null;
    const units = tree.organizations.flatMap((o) => o.businessUnits);
    const teams = units.flatMap((u) => u.teams);

    const allowed = ALLOWED_SCOPES[role ?? ''] ?? ['org', 'bu', 'team', 'user'];
    if (scopeType && scopeId && allowed.includes(scopeType as ScopeType)) {
      const label =
        scopeType === 'org'
          ? tree.organizations.find((o) => o.orgId === scopeId)?.name
          : scopeType === 'bu'
            ? units.find((u) => u.buId === scopeId)?.name
            : scopeType === 'team'
              ? teams.find((t) => t.teamId === scopeId)?.name
              : 'Selected user';
      if (label) return { scopeType: scopeType as ScopeType, scopeId, label, isDefault: false };
    }
    if (role === 'team_manager' && teamId) {
      return {
        scopeType: 'team',
        scopeId: teamId,
        label: teams.find((t) => t.teamId === teamId)?.name ?? 'Your team',
        isDefault: true,
      };
    }
    if (role === 'bu_admin' && buId) {
      return {
        scopeType: 'bu',
        scopeId: buId,
        label: units.find((u) => u.buId === buId)?.name ?? 'Your business unit',
        isDefault: true,
      };
    }
    return { scopeType: 'org', scopeId: org.orgId, label: org.name, isDefault: true };
  }, [tree, role, buId, teamId, scopeType, scopeId]);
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

  return (
    <>
      {scope ? (
        <AsyncScopePicker
          tree={tree}
          value={{
            scopeType: scope.scopeType,
            scopeId: scope.scopeId,
            label: scope.scopeType === 'user' ? (scopeLabel ?? scope.label) : scope.label,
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
