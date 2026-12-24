import { useMemo } from 'react';
import type { ScopeType, UsageTimeRange } from '@agy/shared';
import { AsyncScopePicker } from '../AsyncScopePicker';
import { useRoute } from '../../router';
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
              : 'Selected person';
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
        label: units.find((u) => u.buId === buId)?.name ?? 'Your unit',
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

export interface SelectedPeriod {
  range: UsageTimeRange;
  /** `YYYY-MM` when a past month is selected. */
  month: string | null;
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

export function usePeriod(): SelectedPeriod {
  const { route } = useRoute();
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(route.params.month ?? '') ? route.params.month! : null;
  const range = RANGES.find((r) => r.id === route.params.range) ?? RANGES[0];
  return month
    ? { range: 'mtd', month, label: monthLabel(month) }
    : { range: range.id, month: null, label: range.label };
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
  /** `months` for pages about a billing month, `all` for pages that also accept rolling ranges, `none` to hide it. */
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
  const currentMonth = tree?.billingMonth && /^\d{4}-\d{2}$/.test(tree.billingMonth) ? monthLabel(tree.billingMonth).split(' ')[0] : null;
  const showsNow = period.month === null && period.range === 'mtd';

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
          onChange={(next) => setParams({ scopeType: next.scopeType, scopeId: next.scopeId }, { replace: false })}
        />
      ) : (
        <span aria-hidden="true" className="h-[34px] w-44 animate-pulse rounded-[9px] bg-well" />
      )}
      {periods === 'none' ? null : (
        <PeriodPicker
          value={period.month ?? period.range}
          label={showsNow ? (currentMonth ?? period.label) : period.label}
          ranges={periods === 'all' ? RANGES : RANGES.slice(0, 1)}
          months={months}
          align={align}
          onChange={(value) => {
            const isMonth = /^\d{4}-\d{2}$/.test(value);
            setParams(
              { month: isMonth ? value : undefined, range: isMonth || value === 'mtd' ? undefined : value },
              { replace: false },
            );
          }}
        />
      )}
    </>
  );
}
