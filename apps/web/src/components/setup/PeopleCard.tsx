import type { OnboardingHierarchySummary } from '@agy/shared';
import { Search, Users } from 'lucide-react';
import { formatDisplayCurrency, formatRoleLabel } from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { UserStatusTag } from '../StatusTag';
import { Card } from '../ui/Card';
import { Face } from '../ui/Face';
import { Table, Th } from '../ui/Table';
import type { PeopleStep } from './usePeopleStep';

/** Everyone who can get in, a page at a time. */
export function PeopleCard({
  people,
  summary,
}: {
  people: PeopleStep;
  /** Stands in until the list is loaded, or when it cannot be. */
  summary: OnboardingHierarchySummary | undefined;
}) {
  const { people: list, showLeft } = people;
  const active = list?.facets.active ?? summary?.activeUserCount ?? 0;
  const left = list ? list.facets.offboarded + list.facets.suspended : (summary?.offboardedUserCount ?? 0);

  const teamName = new Map((summary?.teams ?? []).map((t) => [t.teamId, `${t.name} (${t.buName})`]));
  const rows = list
    ? list.items.map((u) => ({
        userId: u.userId,
        name: u.displayName,
        email: u.email,
        team: `${u.teamName} (${u.buName})`,
        role: u.role,
        cap: u.monthlyUncapped ? 'No cap' : formatDisplayCurrency(u.effectiveLimitUsd, { decimals: 0 }),
        status: u.userStatus,
      }))
    : (summary?.users ?? [])
        .filter((u) => showLeft || u.status === 'active')
        .map((u) => ({
          userId: u.userId,
          name: u.displayName,
          email: u.email,
          team: teamName.get(u.teamId) ?? u.teamId,
          role: u.role,
          cap: '',
          status: u.status,
        }));

  return (
    <Card
      flush
      icon={Users}
      title={`${active.toLocaleString('en-US')} ${active === 1 ? 'person has' : 'people have'} access`}
      action={
        left > 0 || showLeft ? (
          <button
            type="button"
            data-testid="onboarding-toggle-offboarded"
            aria-pressed={showLeft}
            onClick={people.toggleLeft}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            {showLeft ? 'Hide people without access' : `Show ${left.toLocaleString('en-US')} without access`}
          </button>
        ) : null
      }
    >
      <div className="relative mx-[18px] mb-3.5 max-w-sm">
        <Search
          className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted"
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <input
          type="search"
          aria-label="Search people by name or email"
          value={people.search}
          onChange={(e) => people.setSearch(e.target.value)}
          placeholder="Search by name or email"
          className="ledger-input pl-8.5"
        />
      </div>
      <Table
        bare
        minWidth={640}
        label="People with access"
        testId="onboarding-synced-users-table"
        footer={
          list && (list.total > list.pageSize || people.page > 1) ? (
            <PaginationBar
              page={list.page}
              pageSize={list.pageSize}
              total={list.total}
              totalPages={list.totalPages}
              itemLabel="people"
              onPageChange={people.setPage}
            />
          ) : null
        }
      >
        <thead>
          <tr>
            <Th>Person</Th>
            <Th>Team</Th>
            <Th>Role</Th>
            <Th align="right">Monthly cap</Th>
            <Th>Status</Th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={5} className="py-6 text-center text-muted">
                {people.search.trim() ? 'Nobody matches this search.' : 'Nobody here yet.'}
              </td>
            </tr>
          ) : (
            rows.map((u) => (
              <tr key={u.userId}>
                <td>
                  <span className="flex items-center gap-2.5">
                    <Face name={u.name} />
                    <span className="min-w-0">
                      <span className="block font-medium text-ink">{u.name}</span>
                      <span className="block text-caption text-muted">{u.email}</span>
                    </span>
                  </span>
                </td>
                <td className="text-mid">{u.team}</td>
                <td className="text-ink">{formatRoleLabel(u.role)}</td>
                <td className="text-right font-mono-tabular text-ink">{u.cap}</td>
                <td>
                  <UserStatusTag status={u.status} />
                </td>
              </tr>
            ))
          )}
        </tbody>
      </Table>
    </Card>
  );
}
