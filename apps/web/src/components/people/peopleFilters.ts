import type { UserRole } from '@agy/shared';
import type { PaginatedUsersParams } from '../../api/client';
import type { RouteParams } from '../../routes';
import { getActiveDisplayCurrency } from '../../utils/format';
import { formatMoney } from '../viz';

export type PeopleStatusFilter = 'all' | 'active' | 'near_cap' | 'cheaper_model' | 'stopped' | 'suspended' | 'offboarded' | 'conflict';
export type PeopleSort = NonNullable<PaginatedUsersParams['sortBy']>;

export const ROLE_OPTIONS: ReadonlyArray<{ id: UserRole; label: string }> = [
  { id: 'org_admin', label: 'Organization admin' },
  { id: 'bu_admin', label: 'Business unit admin' },
  { id: 'team_manager', label: 'Team manager' },
  { id: 'finops_viewer', label: 'FinOps viewer' },
  { id: 'security_auditor', label: 'Security auditor' },
  { id: 'developer', label: 'Developer' },
];

export const STATUS_OPTIONS: ReadonlyArray<{ id: Exclude<PeopleStatusFilter, 'all'>; label: string }> = [
  { id: 'active', label: 'Active' },
  { id: 'near_cap', label: 'Near limit' },
  { id: 'cheaper_model', label: 'Downgraded' },
  { id: 'stopped', label: 'Limit reached' },
  { id: 'suspended', label: 'Suspended' },
  { id: 'offboarded', label: 'Offboarded' },
  { id: 'conflict', label: 'Sign-in conflict' },
];

export const SORT_OPTIONS: ReadonlyArray<{ id: PeopleSort; label: string }> = [
  { id: 'spend_desc', label: 'Highest spend' },
  { id: 'utilization_desc', label: 'Highest utilization' },
  { id: 'requests_desc', label: 'Most requests' },
  { id: 'name_asc', label: 'Name (A–Z)' },
];

/** Names used by links from earlier releases. */
const OLD_STATUS: Record<string, PeopleStatusFilter> = { alert: 'near_cap', downgraded: 'cheaper_model', blocked: 'stopped', left: 'offboarded' };

function parseStatus(raw = ''): PeopleStatusFilter {
  const id = raw.trim().toLowerCase();
  return STATUS_OPTIONS.find((o) => o.id === id)?.id ?? OLD_STATUS[id] ?? 'all';
}

/** Spend this month, from `fromUsd` up to but not including `toUsd`. Either end may be open. */
export interface SpendRange {
  fromUsd: number | null;
  toUsd: number | null;
}

/** Reads "0.5-1.25", "10-" or "-1" from the address. */
export function parseSpendRange(raw = ''): SpendRange | null {
  const match = /^(\d+(?:\.\d+)?)?-(\d+(?:\.\d+)?)?$/.exec(raw.trim());
  if (!match || (match[1] === undefined && match[2] === undefined)) return null;
  const fromUsd = match[1] === undefined ? null : Number(match[1]);
  const toUsd = match[2] === undefined ? null : Number(match[2]);
  return fromUsd !== null && toUsd !== null && fromUsd >= toUsd ? null : { fromUsd, toUsd };
}

export const writeSpendRange = ({ fromUsd, toUsd }: SpendRange) => `${fromUsd ?? ''}-${toUsd ?? ''}`;

export function describeSpendRange({ fromUsd, toUsd }: SpendRange): string {
  if (fromUsd === null) return `Under ${formatMoney(toUsd ?? 0)}`;
  if (toUsd === null) return `Over ${formatMoney(fromUsd)}`;
  return `${formatMoney(fromUsd)} to ${formatMoney(toUsd)}`;
}

/** Three round ranges around the person in the middle, in the organization's currency. */
export function spendPresets(medianUsd: number, activeCount: number): SpendRange[] {
  if (!(medianUsd > 0) || activeCount < 10) return [];
  const { rate } = getActiveDisplayCurrency();
  const decade = Math.floor(Math.log10(medianUsd * rate));
  const [low, high] = [decade, decade + 1].map((d) => Number((10 ** d / rate).toPrecision(6)));
  return [
    { fromUsd: null, toUsd: low },
    { fromUsd: low, toUsd: high },
    { fromUsd: high, toUsd: null },
  ];
}

export interface PeopleFilters {
  q: string;
  role: UserRole | '';
  status: PeopleStatusFilter;
  sort: PeopleSort;
  spend: SpendRange | null;
  dormant: boolean;
}

export function parsePeopleFilters(params: RouteParams): PeopleFilters {
  const isDormant = (params.spend ?? '').trim().toLowerCase() === 'dormant';
  return {
    q: params.q ?? '',
    role: ROLE_OPTIONS.find((o) => o.id === params.role)?.id ?? '',
    status: parseStatus(params.status),
    sort: SORT_OPTIONS.find((o) => o.id === params.action)?.id ?? 'spend_desc',
    spend: isDormant ? null : parseSpendRange(params.spend),
    dormant: isDormant,
  };
}

const STATUS_QUERY: Record<PeopleStatusFilter, Pick<PaginatedUsersParams, 'userStatus' | 'budgetStatus' | 'hasConflict'>> = {
  all: {},
  active: { userStatus: 'active' },
  near_cap: { userStatus: 'active', budgetStatus: 'alert' },
  cheaper_model: { userStatus: 'active', budgetStatus: 'downgraded' },
  stopped: { userStatus: 'active', budgetStatus: 'blocked' },
  suspended: { userStatus: 'suspended' },
  offboarded: { userStatus: 'offboarded' },
  conflict: { hasConflict: true },
};

/** The filters as the server knows them, without the page. */
export function toPeopleQuery(filters: PeopleFilters, scope: { buId?: string; teamId?: string }): PaginatedUsersParams {
  return {
    q: filters.q || undefined,
    ...scope,
    role: filters.role || undefined,
    ...STATUS_QUERY[filters.status],
    // Dormant ($0) uses [0, 0.0000005) since server maxSpendUsd is exclusive (>=).
    // Someone without spend is on none of the dots, so an open start still means "some spend".
    minSpendUsd: filters.dormant ? 0 : filters.spend ? (filters.spend.fromUsd ?? 0.0000001) : undefined,
    maxSpendUsd: filters.dormant ? 0.0000005 : (filters.spend?.toUsd ?? undefined),
    sortBy: filters.sort,
  };
}
