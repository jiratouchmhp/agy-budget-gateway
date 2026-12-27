import type { IdpProvider, PaginatedUsersQuery, UserRole } from '@agy/shared';
import type { PaginatedUsersParams } from '../../api/client';
import type { RouteParams } from '../../routes';
import { formatIdpProviderLabel, getActiveDisplayCurrency } from '../../utils/format';
import { formatMoney } from '../viz';

export type PeopleStatusFilter = 'all' | 'active' | 'suspended' | 'offboarded' | 'conflict';
export type PeopleSort = NonNullable<PaginatedUsersQuery['sortBy']>;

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
  { id: 'suspended', label: 'Suspended' },
  { id: 'offboarded', label: 'Offboarded' },
  { id: 'conflict', label: 'Sign-in conflict' },
];

export const SORT_OPTIONS: ReadonlyArray<{ id: PeopleSort; label: string }> = [
  { id: 'name_asc', label: 'Name (A–Z)' },
  { id: 'role_asc', label: 'Role' },
  { id: 'offboarded_desc', label: 'Recently offboarded' },
];

const KNOWN_IDP_PROVIDERS = new Set<IdpProvider>([
  'gcp_cloud_identity',
  'entra_id',
  'saml_sso',
  'generic_oidc',
  'standalone_local',
  'self_serve',
]);

/** Maps a raw provider facet key (including backend `'local'` fallback) to an `IdpProvider` when applicable. */
export function normalizeProviderFilter(raw: string | null | undefined): IdpProvider | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  const unwrapped = trimmed.startsWith('provider:') ? trimmed.slice('provider:'.length) : trimmed;
  if (unwrapped === 'local') return 'standalone_local';
  return KNOWN_IDP_PROVIDERS.has(unwrapped as IdpProvider) ? (unwrapped as IdpProvider) : null;
}

/** Human-readable label for a directory sign-in provider key (including `'local'`). */
export function formatDirectoryProviderLabel(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed === 'local') return 'Local accounts';
  return formatIdpProviderLabel(trimmed);
}

/** Names used by links from earlier releases. */
const OLD_STATUS: Record<string, PeopleStatusFilter> = {
  left: 'offboarded',
};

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
  source: string;
  status: PeopleStatusFilter;
  sort: PeopleSort;
}

export function parsePeopleFilters(params: RouteParams): PeopleFilters {
  return {
    q: params.q ?? '',
    role: ROLE_OPTIONS.find((o) => o.id === params.role)?.id ?? '',
    source: (params.source ?? '').trim(),
    status: parseStatus(params.status),
    sort: SORT_OPTIONS.find((o) => o.id === params.action)?.id ?? 'name_asc',
  };
}

const STATUS_QUERY: Record<PeopleStatusFilter, Pick<PaginatedUsersParams, 'userStatus' | 'hasConflict'>> = {
  all: {},
  active: { userStatus: 'active' },
  suspended: { userStatus: 'suspended' },
  offboarded: { userStatus: 'offboarded' },
  conflict: { hasConflict: true },
};

/** The directory filters as the server knows them, without the page. */
export function toPeopleQuery(
  filters: PeopleFilters,
  scope: { buId?: string; teamId?: string },
): PaginatedUsersParams {
  const sourceVal = filters.source.trim();
  const provider = sourceVal ? normalizeProviderFilter(sourceVal) : null;
  return {
    q: filters.q || undefined,
    ...scope,
    role: filters.role || undefined,
    ...(sourceVal
      ? provider
        ? { idpProvider: provider }
        : { sourceId: sourceVal.startsWith('source:') ? sourceVal.slice('source:'.length) : sourceVal }
      : {}),
    ...STATUS_QUERY[filters.status],
    sortBy: filters.sort as PaginatedUsersParams['sortBy'],
  };
}
