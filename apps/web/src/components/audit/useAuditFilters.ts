import { useMemo, useState } from 'react';
import { useRoute } from '../../router';
import type { RouteParams } from '../../routes';
import { useSession } from '../../session';
import { parseAuditTimeRange, type AuditTimeRange } from './auditUtils';

/** The filters of an audit list. They live in the address, so a filtered list can be shared. */
export function useAuditFilters(defaultRange: AuditTimeRange) {
  const { route, setParams } = useRoute();
  const { role, tree, treeError } = useSession();
  const { q = '', kind = '', status = '', app = '', day, scopeType, scopeId } = route.params;
  const range = parseAuditTimeRange(route.params.range, defaultRange);
  const mayChooseUnit =
    !role || role === 'org_admin' || role === 'finops_viewer' || role === 'security_auditor';
  const unitId = mayChooseUnit && scopeType === 'bu' ? (scopeId ?? '') : '';
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const clearDates = () => {
    setFromDate('');
    setToDate('');
  };
  const set = (patch: RouteParams) => setParams(patch, { replace: true });
  return {
    q,
    kind,
    status,
    app,
    range,
    unitId,
    fromDate,
    toDate,
    setFromDate,
    setToDate,
    clearDates,
    day: day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null,
    /** False until the time zone is known, so that nothing is asked for twice. */
    ready: tree !== null || treeError !== null,
    timeZone: tree?.organizations[0]?.policy.resetTimezone || 'UTC',
    hasFilters: Boolean(q || kind || status || app || unitId || day || fromDate || toDate),
    set,
    setRange: (next: AuditTimeRange) => {
      clearDates();
      set({ range: next === defaultRange ? undefined : next, day: undefined });
    },
    setDay: (next: string | null) => set({ day: next ?? undefined }),
    clear: (patch: RouteParams = {}) => {
      clearDates();
      set({ q: undefined, kind: undefined, status: undefined, app: undefined, scopeType: undefined, scopeId: undefined, day: undefined, ...patch });
    },
  };
}

export type AuditFilters = ReturnType<typeof useAuditFilters>;

/** The page of a list. It goes back to the first page by itself when the filters change. */
export function usePage(filterKey: string): [number, (page: number) => void] {
  const [at, setAt] = useState({ filterKey, page: 1 });
  return [at.filterKey === filterKey ? at.page : 1, (page) => setAt({ filterKey, page })];
}

/** Units to choose from, or an empty list when there is nothing to choose. */
export function useUnitOptions() {
  const { role, tree } = useSession();
  return useMemo(() => {
    const units = (tree?.organizations?.[0]?.businessUnits ?? []).filter((u) => u.active);
    const mayChoose =
      !role || role === 'org_admin' || role === 'finops_viewer' || role === 'security_auditor';
    return mayChoose && units.length > 1 ? units.map((u) => ({ value: u.buId, label: u.name })) : [];
  }, [role, tree]);
}
