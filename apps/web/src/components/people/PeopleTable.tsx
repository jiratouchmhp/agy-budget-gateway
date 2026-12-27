import { useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { resolvePersonBudgetStatus, type BudgetStatus } from '@agy/shared';
import { ArrowDownRight, Ban, Check, KeyRound, Shield, ShieldCheck, type LucideIcon } from 'lucide-react';
import { getSeries } from '../../api/series';
import { routeHref } from '../../routes';
import { cn } from '../../utils/cn';
import { formatRelativeTime, formatRoleLabel, formatUsdSubtitle } from '../../utils/format';
import { describeParentCap, formatCapMoney, usedPercent, type DirectoryPerson } from '../budgets/budgetsUtils';
import {
  buildOffboardedTooltip,
  formatStatusSourceMeta,
  resolveSecondaryTeams,
} from './offboardingMeta';
import { CapMeter } from '../ui/Bars';
import { Chip } from '../ui/Chip';
import { colorFor, useColorVersion } from '../ui/colors';
import { Face } from '../ui/Face';
import { MenuButton, type MenuItem } from '../ui/Menu';
import { Skeleton } from '../ui/Page';
import { rememberScopedPerson } from '../ui/ScopeBar';
import { Table, Th } from '../ui/Table';
import type { Tone } from '../ui/tones';
import { Sparkline, formatMoney, formatPercentWhole } from '../viz';
import type { PeopleSort } from './peopleFilters';

/** Below this width the role and the spend move into other cells, so that no action falls outside the page. */
const WIDE_ONLY = 'max-[1399px]:hidden';
/** On a phone the status sits under the name, because the other columns need scrolling. */
const NOT_PHONE = 'max-sm:hidden';
const NARROW_ONLY = 'min-[1400px]:hidden';

type Trends = { days: string[]; byPerson: Map<string, number[]> };

/** Spend per day of the people on this page of the list. */
function useTrends(ids: readonly string[], version: number) {
  const [trends, setTrends] = useState<Trends | null>(null);
  const [failed, setFailed] = useState(false);
  const key = ids.join(',');
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    setFailed(false);
    getSeries(['spend_by_person'], { range: 'mtd', userIds: key.split(',') }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setTrends({ days: res.days, byPerson: new Map((res.spendByPerson ?? []).map((r) => [r.userId, r.values])) });
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [key, version]);
  return { trends, failed };
}

function Trend({ person, trends, failed }: { person: DirectoryPerson; trends: Trends | null; failed: boolean }) {
  const values = trends?.byPerson.get(person.userId);
  if (values?.some((v) => v > 0)) {
    return (
      <span className="block w-[68px]">
        <Sparkline values={values} color={colorFor('unit', person.buId)} label={`${person.displayName}, spend per day this month`} />
      </span>
    );
  }
  if (values || failed || person.monthlySpendUsd <= 0) {
    return <span className="text-caption text-muted">{failed && person.monthlySpendUsd > 0 ? 'Not loaded' : 'No spend'}</span>;
  }
  return <Skeleton className="h-7 w-[68px]" />;
}

const STATUS_CHIPS: Record<BudgetStatus, { tone: Tone; icon?: LucideIcon; label: string }> = {
  healthy: { tone: 'good', icon: Check, label: 'On track' },
  alert: { tone: 'warn', label: 'Near limit' },
  downgraded: { tone: 'hot', icon: ArrowDownRight, label: 'Downgraded' },
  blocked: { tone: 'bad', icon: Ban, label: 'Limit reached' },
};

function PersonStatus({ person, capUsageByScopeId }: { person: DirectoryPerson; capUsageByScopeId: ReadonlyMap<string, number> }) {
  const active = person.userStatus === 'active';
  // The same rule as the status filter and the counts: a stop or cheaper model can also come from the team, unit or organization.
  const chip = STATUS_CHIPS[resolvePersonBudgetStatus(person.effectiveStatus ?? person.status, person.status)];
  const above = active ? describeParentCap(person, capUsageByScopeId) : null;
  const sourceMeta = active ? null : formatStatusSourceMeta(person);
  const inactiveTooltip = active ? undefined : buildOffboardedTooltip(person);
  return (
    <div className="flex flex-col items-start gap-1">
      {active ? (
        <Chip tone={chip.tone} icon={chip.icon}>
          {chip.label}
        </Chip>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-1">
            {person.userStatus === 'suspended' ? (
              <Chip tone="warn" title={inactiveTooltip}>
                Suspended
              </Chip>
            ) : (
              <Chip title={inactiveTooltip}>Offboarded</Chip>
            )}
            {sourceMeta ? (
              <span data-testid={`people-status-source-${person.userId}`} title={inactiveTooltip}>
                <Chip tone={sourceMeta.tone} title={inactiveTooltip}>
                  {sourceMeta.label}
                </Chip>
              </span>
            ) : null}
          </div>
          {person.offboardedAt ? (
            <span
              data-testid={`people-offboarded-at-${person.userId}`}
              title={inactiveTooltip}
              className="text-caption text-muted"
            >
              {formatRelativeTime(person.offboardedAt)}
            </span>
          ) : null}
        </>
      )}
      {above ? <span className={cn('text-caption font-medium', above.toneClass)}>{above.label}</span> : null}
      {person.identityConflict ? (
        <Chip tone="warn" icon={KeyRound} title="Two sign-in sources disagree about this person">
          Sign-in conflict
        </Chip>
      ) : null}
    </div>
  );
}

export type ClientPosture = 'device' | 'mtls' | 'key';

const POSTURE_BADGES: Record<ClientPosture, { label: string; title: string; tone: Tone; icon: LucideIcon }> = {
  device: {
    label: 'Device proof',
    title: 'Verified workstation device binding',
    tone: 'good',
    icon: ShieldCheck,
  },
  mtls: {
    label: 'mTLS',
    title: 'Mutual TLS workstation certificate',
    tone: 'blue',
    icon: Shield,
  },
  key: {
    label: 'Key',
    title: 'Active personal API key',
    tone: 'plain',
    icon: KeyRound,
  },
};

export interface PeopleSelection {
  ids: ReadonlySet<string>;
  /** Why this person cannot be selected, or null when they can. */
  blockedReason: (person: DirectoryPerson) => string | null;
  toggle: (person: DirectoryPerson) => void;
  toggleAll: () => void;
  all: boolean;
  some: boolean;
  none: boolean;
}

function openPersonDeepDive(e: MouseEvent<HTMLAnchorElement>, person: DirectoryPerson) {
  rememberScopedPerson({
    userId: person.userId,
    displayName: person.displayName,
    email: person.email,
    orgId: person.orgId,
    buId: person.buId,
    buName: person.buName,
    teamId: person.teamId,
    teamName: person.teamName,
  });
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
    return;
  }
  e.preventDefault();
  const href = routeHref({ page: 'costs', params: { scopeType: 'user', scopeId: person.userId } });
  window.history.pushState({}, '', href);
  window.dispatchEvent(new PopStateEvent('popstate'));
  window.scrollTo?.(0, 0);
}

/** One page of people: their team, spend per day, personal cap and status. */
export function PeopleTable({
  people,
  version,
  capUsageByScopeId,
  postureByUserId,
  teamNameById,
  selection,
  sort,
  onSort,
  actions,
  footer,
  hideTeamColumn = false,
}: {
  people: readonly DirectoryPerson[];
  version: number;
  capUsageByScopeId: ReadonlyMap<string, number>;
  /** Optional map of per-person client auth posture (`device` / `mtls` / `key`). */
  postureByUserId?: ReadonlyMap<string, ClientPosture>;
  /** Optional lookup from teamId to human-readable team name for secondary team badges. */
  teamNameById?: ReadonlyMap<string, string>;
  /** Left out for people who may not change anyone. */
  selection?: PeopleSelection;
  sort: PeopleSort;
  onSort: (sort: PeopleSort) => void;
  actions: (person: DirectoryPerson) => { items: readonly MenuItem[]; onEditCap?: () => void };
  footer?: ReactNode;
  hideTeamColumn?: boolean;
}) {
  useColorVersion();
  const { trends, failed } = useTrends(
    people.map((p) => p.userId),
    version,
  );
  const sortable = (id: PeopleSort, direction: 'asc' | 'desc') => ({ sorted: sort === id ? direction : null, onSort: () => onSort(id) });
  return (
    <Table
      label="People"
      bare
      testId="people-directory"
      footer={footer}
      className={cn(
        '[&_td]:px-1.5! [&_th]:px-1.5! min-[1400px]:[&_td]:px-2! min-[1400px]:[&_th]:px-2! [&_table]:min-w-[350px]',
        hideTeamColumn ? 'sm:[&_table]:min-w-[660px]' : 'sm:[&_table]:min-w-[780px]',
      )}
    >
      <thead>
        <tr>
          {selection ? (
            <Th className="w-8 pl-3.5!">
              <input
                type="checkbox"
                aria-label="Select everyone on this page"
                data-testid="people-select-all-checkbox"
                checked={selection.all}
                disabled={selection.none}
                ref={(el) => {
                  if (el) el.indeterminate = selection.some;
                }}
                onChange={selection.toggleAll}
                className="block size-4 rounded border-line accent-plot disabled:cursor-not-allowed disabled:opacity-40"
              />
            </Th>
          ) : null}
          <Th {...sortable('name_asc', 'asc')}>Person</Th>
          {hideTeamColumn ? null : <Th className={NOT_PHONE}>Team</Th>}
          <Th className={WIDE_ONLY}>Role</Th>
          <Th className={NOT_PHONE}>Daily trend</Th>
          <Th align="right" className={WIDE_ONLY} {...sortable('spend_desc', 'desc')}>
            Spend
          </Th>
          <Th className="w-[15%] min-w-[144px]" {...sortable('utilization_desc', 'desc')}>
            Personal cap
          </Th>
          <Th className={NOT_PHONE}>Status</Th>
          <Th className="pr-3.5!">
            <span className="sr-only">Actions</span>
          </Th>
        </tr>
      </thead>
      <tbody>
        {people.map((p) => {
          const { items, onEditCap } = actions(p);
          const selected = selection?.ids.has(p.userId) ?? false;
          const blocked = selection?.blockedReason(p) ?? null;
          const uncapped = Boolean(p.monthlyUncapped || p.policy.monthlyUncapped);
          const spend = (
            <span title={formatUsdSubtitle(p.monthlySpendUsd, 2) ?? undefined} className="font-mono-tabular font-semibold text-ink">
              {formatMoney(p.monthlySpendUsd)}
            </span>
          );
          const posture: ClientPosture | undefined =
            postureByUserId?.get(p.userId) ?? (p.activeKeyCount > 0 ? 'key' : undefined);
          const postureMeta = posture ? POSTURE_BADGES[posture] : null;
          const secondaryTeams = resolveSecondaryTeams(p, teamNameById);
          const secondaryTeamLabel =
            secondaryTeams.length > 0
              ? `+${secondaryTeams.length} ${secondaryTeams.length === 1 ? 'team' : 'teams'}`
              : null;
          const secondaryTeamTooltip =
            secondaryTeams.length > 0
              ? `Additional teams: ${secondaryTeams.map((t) => t.teamName).join(', ')}`
              : undefined;
          return (
            <tr key={p.userId} data-testid={`people-row-${p.userId}`} data-selected={selected || undefined}>
              {selection ? (
                <td className="pl-3.5!">
                  <input
                    type="checkbox"
                    aria-label={`Select ${p.displayName}`}
                    data-testid={`people-select-row-${p.userId}`}
                    checked={selected}
                    disabled={blocked !== null}
                    title={blocked ?? undefined}
                    onChange={() => selection.toggle(p)}
                    className="block size-4 rounded border-line accent-plot disabled:cursor-not-allowed disabled:opacity-40"
                  />
                </td>
              ) : null}
              <td>
                <div className="flex items-center gap-2">
                  <Face name={p.displayName} />
                  <div className="min-w-0">
                    <div className="flex flex-nowrap items-center gap-1.5">
                      <a
                        href={routeHref({ page: 'costs', params: { scopeType: 'user', scopeId: p.userId } })}
                        data-testid={`people-inspect-link-${p.userId}`}
                        title={p.displayName}
                        onClick={(e) => openPersonDeepDive(e, p)}
                        className="max-w-[140px] truncate font-semibold text-ink underline-offset-2 transition-colors hover:text-plot hover:underline"
                      >
                        {p.displayName}
                      </a>
                      {postureMeta ? (
                        <Chip
                          tone={postureMeta.tone}
                          icon={postureMeta.icon}
                          title={postureMeta.title}
                          className="shrink-0"
                        >
                          {postureMeta.label}
                        </Chip>
                      ) : null}
                    </div>
                    <p title={p.email} className="max-w-[180px] truncate text-caption text-muted">
                      {p.email}
                    </p>
                    {!hideTeamColumn ? (
                      <p className="truncate text-caption text-muted sm:hidden">
                        {p.teamName}
                        {secondaryTeamLabel ? ` · ${secondaryTeamLabel}` : ''}
                      </p>
                    ) : null}
                    <div className="mt-1 sm:hidden">
                      <PersonStatus person={p} capUsageByScopeId={capUsageByScopeId} />
                    </div>
                  </div>
                </div>
              </td>
              {hideTeamColumn ? null : (
                <td className={NOT_PHONE}>
                  <div className="flex max-w-[185px] items-center gap-1.5 min-[1400px]:max-w-[210px]">
                    <span aria-hidden="true" style={{ background: colorFor('unit', p.buId) }} className="size-2 shrink-0 rounded-[3px]" />
                    <span title={p.teamName} className="truncate text-ink">
                      {p.teamName}
                    </span>
                    {secondaryTeamLabel ? (
                      <span
                        data-testid={`people-secondary-teams-${p.userId}`}
                        title={secondaryTeamTooltip}
                        className="inline-flex h-[18px] shrink-0 items-center rounded-full border border-accent-border bg-accent-subtle px-1.5 text-caption font-semibold text-plot"
                      >
                        {secondaryTeamLabel}
                      </span>
                    ) : null}
                  </div>
                  <p title={p.buName} className="max-w-[155px] truncate pl-4 text-caption text-muted min-[1400px]:max-w-[175px]">
                    {p.buName}
                    <span className={cn('block', NARROW_ONLY)}>{formatRoleLabel(p.role)}</span>
                  </p>
                </td>
              )}
              <td className={cn('whitespace-nowrap text-mid', WIDE_ONLY)}>{formatRoleLabel(p.role)}</td>
              <td className={NOT_PHONE}>
                <Trend person={p} trends={trends} failed={failed} />
              </td>
              <td className={cn('text-right whitespace-nowrap', WIDE_ONLY)}>{spend}</td>
              <td>
                <div className="mb-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-caption text-muted">
                  <span className="whitespace-nowrap">
                    <span className={NARROW_ONLY}>{spend} · </span>
                    {uncapped ? 'Uncapped' : `${formatPercentWhole(usedPercent(p))} of ${formatCapMoney(p.effectiveLimitUsd)}`}
                  </span>
                  {p.dailyLimitUsd !== null && p.dailyLimitUsd !== undefined ? (
                    <span className="whitespace-nowrap font-mono-tabular">
                      {formatCapMoney(p.dailyLimitUsd)}/d
                    </span>
                  ) : null}
                  <span
                    data-testid={`people-allowance-badge-${p.userId}`}
                    title={
                      p.policy.allowanceSource === 'custom'
                        ? 'Custom individual allowance override'
                        : 'Inherits company, unit, or team default allowance'
                    }
                    className={cn(
                      'inline-flex h-[18px] shrink-0 items-center rounded-full border px-1.5 text-caption font-medium',
                      p.policy.allowanceSource === 'custom'
                        ? 'border-status-alert-border bg-warn-soft text-warn'
                        : 'border-line bg-well text-mid',
                    )}
                  >
                    {p.policy.allowanceSource === 'custom' ? 'Custom' : 'Default'}
                  </span>
                </div>
                <CapMeter
                  usedPct={uncapped ? null : usedPercent(p)}
                  thresholds={{ warn: p.policy.alertPct1, cheaper: p.policy.downgradePct }}
                  label={p.displayName}
                />
              </td>
              <td className={NOT_PHONE}>
                <PersonStatus person={p} capUsageByScopeId={capUsageByScopeId} />
              </td>
              <td className="pr-3.5! text-right whitespace-nowrap">
                <div className="inline-flex items-center justify-end gap-1">
                  {onEditCap ? (
                    <button type="button" data-testid={`btn-edit-user-cap-${p.userId}`} aria-label={`Edit cap for ${p.displayName}`} onClick={onEditCap} className="ledger-btn-secondary ledger-btn-sm px-2!">
                      Edit cap
                    </button>
                  ) : null}
                  <MenuButton icon label={`Actions for ${p.displayName}`} items={items} testId={`btn-user-menu-${p.userId}`} />
                </div>
              </td>
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}
