import type { ReactNode } from 'react';
import type { PaginatedUsersResponse, UserRole } from '@agy/shared';
import { KeyRound, X } from 'lucide-react';
import type { RouteParams } from '../../routes';
import { cn } from '../../utils/cn';
import { pluralize } from '../../utils/format';
import { SearchBox } from '../ui/SearchBox';
import { ROLE_OPTIONS, SORT_OPTIONS, STATUS_OPTIONS, type PeopleFilters } from './peopleFilters';

const selectClass =
  'h-10 rounded-[10px] border border-line bg-card px-2 text-small font-medium text-ink shadow-[var(--elevation-button)] transition-colors hover:border-line-strong sm:h-9';

function FilterSelect({
  label,
  testId,
  id,
  value,
  onChange,
  all,
  options,
  className = '',
}: {
  label: string;
  testId: string;
  id?: string;
  value: string;
  onChange: (value: string) => void;
  /** Text of the first option, which means no filter. */
  all?: string;
  options: ReadonlyArray<{ id: string; label: string }>;
  className?: string;
}) {
  return (
    <select
      id={id}
      data-testid={testId}
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={`${selectClass} ${className}`}
    >
      {all ? <option value="">{all}</option> : null}
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** Search, directory filters, quick lifecycle pills, and sort order for People. */
export function PeopleToolbar({
  filters,
  setParams,
  units,
  teams,
  sources = [],
  unitId,
  teamId,
  fixedUnit,
  data,
  filtered,
  onClear,
  actions,
}: {
  filters: PeopleFilters;
  setParams: (next: RouteParams, options?: { replace?: boolean }) => void;
  /** Empty when this person only sees their own unit or team. */
  units: ReadonlyArray<{ id: string; label: string }>;
  teams: ReadonlyArray<{ id: string; label: string }>;
  /** Available corporate sign-in sources / providers for filtering. */
  sources?: ReadonlyArray<{ id: string; label: string }>;
  unitId: string;
  teamId: string;
  /** This person cannot leave their unit. */
  fixedUnit: boolean;
  data: PaginatedUsersResponse | null;
  filtered: boolean;
  onClear: () => void;
  actions: ReactNode;
}) {
  const set = (next: RouteParams) => setParams(next, { replace: true });
  const everyone = data?.facets.total;
  const conflictCount = data?.facets.conflictCount ?? 0;

  return (
    <div className="space-y-3 px-4 py-3.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <SearchBox
          id="people-search-input"
          testId="people-search-input"
          label="Search people by name, email, or team"
          placeholder={
            everyone && everyone > 1
              ? `Search ${everyone.toLocaleString('en-US')} people`
              : 'Search people'
          }
          value={filters.q}
          onChange={(q) => set({ q: q || undefined })}
          className="sm:w-44 min-[1400px]:w-52"
        />
        {units.length > 0 ? (
          <FilterSelect
            label="Filter by business unit"
            testId="people-unit-filter"
            all="All units"
            value={unitId}
            options={units}
            onChange={(id) =>
              set(id ? { scopeType: 'bu', scopeId: id } : { scopeType: undefined, scopeId: undefined })
            }
            className="max-w-[134px]"
          />
        ) : null}
        {teams.length > 0 ? (
          <FilterSelect
            label="Filter by team"
            testId="people-team-filter"
            all="All teams"
            value={teamId}
            options={teams}
            onChange={(id) =>
              set(
                id
                  ? { scopeType: 'team', scopeId: id }
                  : unitId && !fixedUnit
                    ? { scopeType: 'bu', scopeId: unitId }
                    : { scopeType: undefined, scopeId: undefined },
              )
            }
            className="max-w-[120px]"
          />
        ) : null}
        <FilterSelect
          id="people-role-filter"
          testId="people-role-filter"
          label="Filter by role"
          all="All roles"
          value={filters.role}
          options={ROLE_OPTIONS}
          onChange={(role) => set({ role: (role as UserRole) || undefined })}
          className="max-w-[116px]"
        />
        {sources.length > 0 ? (
          <FilterSelect
            id="people-source-filter"
            testId="people-source-filter"
            label="Filter by sign-in source"
            all="All sign-in sources"
            value={filters.source}
            options={sources}
            onChange={(source) => set({ source: source || undefined })}
            className="max-w-[164px]"
          />
        ) : null}
        <FilterSelect
          id="people-status-filter"
          testId="people-status-filter"
          label="Filter by status"
          all="All statuses"
          value={filters.status === 'all' ? '' : filters.status}
          options={STATUS_OPTIONS}
          onChange={(status) => set({ status: status || undefined })}
          className="max-w-[126px]"
        />
        <div className="flex items-center gap-1.5 sm:ml-auto">{actions}</div>
      </div>

      <div className="flex min-h-7 flex-wrap items-center gap-x-2.5 gap-y-2 text-small text-mid">
        <p data-testid="people-count">
          {data ? (
            <>
              <b className="font-semibold text-ink">{pluralize(data.total, 'person', 'people')}</b>
              {filtered
                ? ` of ${data.facets.total.toLocaleString('en-US')}`
                : `, ${data.facets.active.toLocaleString('en-US')} active`}
            </>
          ) : (
            'Loading…'
          )}
        </p>
        {data ? (
          <>
            <button
              type="button"
              data-testid="people-active-chip"
              aria-pressed={filters.status === 'active'}
              onClick={() => set({ status: filters.status === 'active' ? undefined : 'active' })}
              className={cn(
                'inline-flex min-h-10 items-center gap-1.5 rounded-full border px-2.5 text-caption font-semibold transition-colors sm:min-h-[26px]',
                filters.status === 'active'
                  ? 'border-accent-border bg-accent-subtle text-plot hover:brightness-95'
                  : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
              )}
            >
              <span>Active ({data.facets.active.toLocaleString('en-US')})</span>
              {filters.status === 'active' ? (
                <X className="size-3" strokeWidth={2.25} aria-hidden="true" />
              ) : null}
            </button>
            <button
              type="button"
              data-testid="people-suspended-chip"
              aria-pressed={filters.status === 'suspended'}
              onClick={() =>
                set({ status: filters.status === 'suspended' ? undefined : 'suspended' })
              }
              className={cn(
                'inline-flex min-h-10 items-center gap-1.5 rounded-full border px-2.5 text-caption font-semibold transition-colors sm:min-h-[26px]',
                filters.status === 'suspended'
                  ? 'border-status-alert-border bg-warn-soft text-warn hover:brightness-95'
                  : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
              )}
            >
              <span>Suspended ({data.facets.suspended.toLocaleString('en-US')})</span>
              {filters.status === 'suspended' ? (
                <X className="size-3" strokeWidth={2.25} aria-hidden="true" />
              ) : null}
            </button>
            <button
              type="button"
              data-testid="people-offboarded-chip"
              aria-pressed={filters.status === 'offboarded'}
              onClick={() =>
                set({ status: filters.status === 'offboarded' ? undefined : 'offboarded' })
              }
              className={cn(
                'inline-flex min-h-10 items-center gap-1.5 rounded-full border px-2.5 text-caption font-semibold transition-colors sm:min-h-[26px]',
                filters.status === 'offboarded'
                  ? 'border-status-blocked-border bg-bad-soft text-bad hover:brightness-95'
                  : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
              )}
            >
              <span>Offboarded ({data.facets.offboarded.toLocaleString('en-US')})</span>
              {filters.status === 'offboarded' ? (
                <X className="size-3" strokeWidth={2.25} aria-hidden="true" />
              ) : null}
            </button>
            {conflictCount > 0 || filters.status === 'conflict' ? (
              <button
                type="button"
                data-testid="people-conflict-chip"
                aria-pressed={filters.status === 'conflict'}
                onClick={() =>
                  set({ status: filters.status === 'conflict' ? undefined : 'conflict' })
                }
                className={cn(
                  'inline-flex min-h-10 items-center gap-1.5 rounded-full border px-2.5 text-caption font-semibold transition-colors sm:min-h-[26px]',
                  filters.status === 'conflict'
                    ? 'border-status-alert-border bg-warn-soft text-warn hover:brightness-95'
                    : 'border-status-alert-border/70 bg-warn-soft/45 text-warn hover:bg-warn-soft',
                )}
              >
                <KeyRound className="size-3" strokeWidth={2} aria-hidden="true" />
                <span>Sign-in conflicts ({conflictCount.toLocaleString('en-US')})</span>
                {filters.status === 'conflict' ? (
                  <X className="size-3" strokeWidth={2.25} aria-hidden="true" />
                ) : null}
              </button>
            ) : null}
          </>
        ) : null}
        {filtered ? (
          <button
            type="button"
            data-testid="people-clear-filters"
            onClick={onClear}
            className="font-medium text-plot hover:underline max-sm:min-h-10"
          >
            Clear filters
          </button>
        ) : null}
        <label className="ml-auto flex items-center gap-2">
          <span className="text-muted">Sort</span>
          <FilterSelect
            testId="people-sort-select"
            label="Sort people"
            value={filters.sort}
            options={SORT_OPTIONS}
            onChange={(id) => set({ action: id === 'name_asc' ? undefined : id })}
          />
        </label>
      </div>
    </div>
  );
}
