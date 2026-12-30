import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { willGoOver, type BusinessUnitNode, type CapForecast, type OrgNode, type TeamNode } from '@agy/shared';
import { ArrowDownRight, Ban, Check, ChevronRight, Clock } from 'lucide-react';
import { Link } from '../../router';
import type { RouteParams } from '../../routes';
import { cn } from '../../utils/cn';
import { formatUsdSubtitle, pluralize } from '../../utils/format';
import { CapMeter } from '../ui/Bars';
import { Chip } from '../ui/Chip';
import { colorFor, useColorVersion } from '../ui/colors';
import { MenuButton, type MenuItem } from '../ui/Menu';
import { Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import { Sparkline, formatMoney, formatPercentWhole } from '../viz';
import { capStatus, nodeId, scopeKey, shortDay, toCap, type BudgetForecasts, type BudgetKind, type BudgetNode } from './budgetForecast';
import { formatCapMoney, formatLeftMoney, usedPercent } from './budgetsUtils';

const CAPTION = 'text-caption text-muted min-[1400px]:whitespace-nowrap';
const MARKS = { stop: Ban, clock: Clock, cheaper: ArrowDownRight, check: Check, none: undefined } as const;
const DAY_MS = 86_400_000;
export const TOPUP_EXPIRING_SOON_DAYS = 3;

/** Returns the earliest active temporary top-up expiring within 3 days, or null otherwise. */
export function getExpiringTopUpInfo(
  node: BudgetNode,
  nowMs = Date.now(),
): { expiresAt: string; daysRemaining: number } | null {
  if (!(node.activeTopupUsd > 0)) return null;
  let earliestMs: number | null = null;
  let earliestIso: string | null = null;
  const grants = node.policy?.activeTopupGrants;
  if (Array.isArray(grants) && grants.length > 0) {
    for (const grant of grants) {
      if (!grant || !(grant.amountUsd > 0) || typeof grant.expiresAt !== 'string') continue;
      const expMs = Date.parse(grant.expiresAt);
      if (!Number.isFinite(expMs) || expMs <= nowMs) continue;
      if (earliestMs === null || expMs < earliestMs) {
        earliestMs = expMs;
        earliestIso = grant.expiresAt;
      }
    }
  } else {
    const fallback = node.topupExpiresAt ?? node.policy?.tempTopupExpiresAt ?? null;
    if (fallback) {
      const expMs = Date.parse(fallback);
      if (Number.isFinite(expMs) && expMs > nowMs) {
        earliestMs = expMs;
        earliestIso = fallback;
      }
    }
  }
  if (earliestMs === null || !earliestIso) return null;
  const remainingMs = earliestMs - nowMs;
  if (remainingMs <= 0 || remainingMs > TOPUP_EXPIRING_SOON_DAYS * DAY_MS) return null;
  return {
    expiresAt: earliestIso,
    daysRemaining: Math.max(1, Math.ceil(remainingMs / DAY_MS)),
  };
}

export type BudgetSortKey = 'name' | 'spent' | 'utilization' | 'cap' | 'projected' | 'days_left';
export type SortDirection = 'asc' | 'desc';

export interface UnitRow {
  bu: BusinessUnitNode;
  teams: TeamNode[];
  open: boolean;
}

interface RowContext {
  forecasts: BudgetForecasts | null;
  /** The forecasts could not be loaded, so nothing more will come. */
  failed: boolean;
}

const DEFAULT_SORT_DIR: Record<BudgetSortKey, SortDirection> = {
  name: 'asc',
  spent: 'desc',
  utilization: 'desc',
  cap: 'desc',
  projected: 'desc',
  days_left: 'asc',
};

/** Computes projected calendar days until a scope hits 100% hard-stop cap (0 if already exhausted, null if uncapped/unknown). */
export function computeDaysLeft(
  kind: BudgetKind,
  node: BudgetNode,
  forecasts: BudgetForecasts | null,
): number | null {
  if (!node.active) return null;
  const cap = toCap(kind, node, forecasts);
  if (cap.capUsd === null) return null;
  if (cap.capUsd <= 0 || cap.status === 'blocked' || cap.usedUsd >= cap.capUsd) return 0;

  const todayKey =
    forecasts && forecasts.days.length > 0
      ? forecasts.days[forecasts.days.length - 1]
      : new Date().toISOString().slice(0, 10);

  if (cap.stopsOn) {
    const diffMs = Date.parse(`${cap.stopsOn.slice(0, 10)}T00:00:00Z`) - Date.parse(`${todayKey.slice(0, 10)}T00:00:00Z`);
    if (Number.isFinite(diffMs)) {
      return Math.max(0, Math.ceil(diffMs / 86_400_000));
    }
  }

  // When not stopping within the current month, estimate runway days from daily spend pace so sorting remains informative.
  const elapsedDays = forecasts?.days.length ?? 0;
  if (elapsedDays > 0 && cap.usedUsd > 0) {
    const dailyPace = cap.usedUsd / elapsedDays;
    if (dailyPace > 0) {
      return Math.max(1, Math.ceil((cap.capUsd - cap.usedUsd) / dailyPace));
    }
  }
  return null;
}

function compareNullableNumbers(a: number | null, b: number | null, dir: SortDirection): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return dir === 'asc' ? a - b : b - a;
}

function compareNodes(
  kind: BudgetKind,
  a: BudgetNode,
  b: BudgetNode,
  key: BudgetSortKey,
  dir: SortDirection,
  forecasts: BudgetForecasts | null,
): number {
  let cmp = 0;
  if (key === 'name') {
    cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    if (dir === 'desc') cmp = -cmp;
  } else if (key === 'spent') {
    cmp = dir === 'asc' ? a.monthlySpendUsd - b.monthlySpendUsd : b.monthlySpendUsd - a.monthlySpendUsd;
  } else if (key === 'cap') {
    const ca = a.policy.monthlyUncapped ? null : a.effectiveLimitUsd;
    const cb = b.policy.monthlyUncapped ? null : b.effectiveLimitUsd;
    cmp = compareNullableNumbers(ca, cb, dir);
  } else if (key === 'utilization') {
    const ua = a.policy.monthlyUncapped ? null : usedPercent(a);
    const ub = b.policy.monthlyUncapped ? null : usedPercent(b);
    cmp = compareNullableNumbers(ua, ub, dir);
  } else if (key === 'projected') {
    const pa = toCap(kind, a, forecasts).projectedEndUsd;
    const pb = toCap(kind, b, forecasts).projectedEndUsd;
    cmp = compareNullableNumbers(pa, pb, dir);
  } else if (key === 'days_left') {
    const da = computeDaysLeft(kind, a, forecasts);
    const db = computeDaysLeft(kind, b, forecasts);
    cmp = compareNullableNumbers(da, db, dir);
  }
  return cmp !== 0 ? cmp : a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
}

/** Sorts business unit rows and each unit's nested teams by the selected column and direction. */
export function sortBudgetUnitRows(
  rows: readonly UnitRow[],
  sort: { key: BudgetSortKey; dir: SortDirection } | null,
  forecasts: BudgetForecasts | null,
): UnitRow[] {
  if (!sort) return [...rows];
  return [...rows]
    .sort((a, b) => compareNodes('unit', a.bu, b.bu, sort.key, sort.dir, forecasts))
    .map((row) => ({
      ...row,
      teams: [...row.teams].sort((a, b) => compareNodes('team', a, b, sort.key, sort.dir, forecasts)),
    }));
}

/** Compact inline pills displayed when a daily cap, custom member default, or uncapped monitor-only mode is active on a scope. */
function PolicyPills({ kind, node }: { kind: BudgetKind; node: BudgetNode }) {
  const dailyCap =
    typeof node.policy.dailyUsdLimit === 'number' && Number.isFinite(node.policy.dailyUsdLimit) && node.policy.dailyUsdLimit > 0
      ? node.policy.dailyUsdLimit
      : null;

  const memberDaily =
    typeof node.policy.defaultMemberDailyUsdLimit === 'number' &&
    Number.isFinite(node.policy.defaultMemberDailyUsdLimit)
      ? node.policy.defaultMemberDailyUsdLimit
      : null;
  const memberMonthly =
    typeof node.policy.defaultMemberMonthlyUsdLimit === 'number' &&
    Number.isFinite(node.policy.defaultMemberMonthlyUsdLimit)
      ? node.policy.defaultMemberMonthlyUsdLimit
      : null;
  const memberUncapped = node.policy.defaultMemberMonthlyUncapped === true;
  const hasMemberDefault =
    (kind === 'unit' || kind === 'team') &&
    (memberDaily !== null || memberMonthly !== null || memberUncapped);

  const memberDefaultText = hasMemberDefault
    ? (() => {
        const parts: string[] = [];
        if (memberDaily !== null) parts.push(`${formatCapMoney(memberDaily)}/d`);
        if (!memberUncapped && memberMonthly !== null && memberMonthly > 0) {
          parts.push(`${formatCapMoney(memberMonthly)}/mo`);
        }
        return parts.length > 0 ? `Dev: ${parts.join(' · ')}` : null;
      })()
    : null;

  // Capped monitor-only rows already display "Monitor only" / "Over (monitor only)" in the status column.
  const showMonitorPill = node.policy.enforcementMode === 'shadow' && Boolean(node.policy.monthlyUncapped);
  if (dailyCap === null && !memberDefaultText && !showMonitorPill) return null;

  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {memberDefaultText ? (
        <span
          data-testid="budget-pill-member-default"
          title="Custom default allowance for developers in this scope"
          className="inline-flex h-[18px] items-center rounded-full border border-accent-border bg-accent-subtle px-1.5 font-mono-tabular text-caption font-medium text-plot"
        >
          {memberDefaultText}
        </span>
      ) : null}
      {dailyCap !== null ? (
        <span
          data-testid="budget-pill-daily-cap"
          title={`Daily cap: ${formatCapMoney(dailyCap)} per day`}
          className="inline-flex h-[18px] items-center rounded-full border border-line bg-well px-1.5 font-mono-tabular text-caption font-medium text-mid"
        >
          {formatCapMoney(dailyCap)}/d
        </span>
      ) : null}
      {showMonitorPill ? (
        <span
          data-testid="budget-pill-shadow"
          title="Monitor-only mode: threshold breaches are logged without downgrading or blocking requests"
          className="inline-flex h-[18px] items-center rounded-full border border-status-alert-border bg-warn-soft px-1.5 text-caption font-semibold text-warn"
        >
          Monitor only
        </span>
      ) : null}
    </span>
  );
}

function Trend({ kind, node, cap, context }: { kind: BudgetKind; node: BudgetNode; cap: CapForecast; context: RowContext }) {
  const { forecasts, failed } = context;
  if (!forecasts) return failed ? <span className="text-caption text-muted">Not loaded</span> : <Skeleton className="h-7 w-[72px] min-[1400px]:w-[104px]" />;
  const values = forecasts.byScope.get(scopeKey(kind, nodeId(kind, node)))?.values ?? [];
  if (!values.some((v) => v > 0)) return node.monthlySpendUsd > 0 ? <NotVisible /> : <span className="text-caption text-muted">No spend</span>;
  return (
    <span className="block w-[72px] min-[1400px]:w-[104px]">
      <Sparkline
        values={values}
        color={cap.stopsOn ? 'var(--bad-fill)' : kind === 'org' ? 'var(--viz-1)' : colorFor('unit', nodeId(kind, node))}
        label={`${node.name}, spend per day this month`}
      />
    </span>
  );
}

/** A business unit admin sees the cap above their unit, but not how the rest of the organization spends. The same goes for a team manager. */
const NotVisible = () => (
  <span className="text-muted" title="Daily spend is restricted for your role at this level.">
    —<span className="sr-only">Not shown for your role</span>
  </span>
);

/** The cells that are the same for the organization, a unit and a team. */
function Figures({ kind, node, context, isRoot }: { kind: BudgetKind; node: BudgetNode; context: RowContext; isRoot?: boolean }) {
  const cap = toCap(kind, node, context.forecasts);
  const uncapped = cap.capUsd === null;
  const usedPct = uncapped ? null : usedPercent(node);
  const left = formatLeftMoney(node.monthlySpendUsd, node.effectiveLimitUsd, uncapped);
  const over = willGoOver(cap);
  const strong = kind !== 'team' || Boolean(isRoot);
  const expiringTopUp = uncapped ? null : getExpiringTopUpInfo(node);
  return (
    <>
      <td className="max-sm:hidden">
        <Trend kind={kind} node={node} cap={cap} context={context} />
      </td>
      <td className="text-right whitespace-nowrap">
        <span
          data-total-usd={isRoot ? node.monthlySpendUsd : undefined}
          title={formatUsdSubtitle(node.monthlySpendUsd, 2) ?? undefined}
          className="font-mono-tabular font-semibold text-ink"
        >
          {formatMoney(node.monthlySpendUsd)}
        </span>
      </td>
      <td>
        <p className="mb-1.5 font-mono-tabular text-caption whitespace-nowrap text-muted">
          {usedPct === null ? 'Uncapped' : formatPercentWhole(usedPct)}
        </p>
        <CapMeter
          usedPct={usedPct}
          projectedPct={cap.capUsd && cap.projectedEndUsd !== null ? (100 * cap.projectedEndUsd) / cap.capUsd : null}
          thresholds={{ warn: node.policy.alertPct1, cheaper: node.policy.downgradePct }}
          label={node.name}
        />
      </td>
      <td className="text-right whitespace-nowrap">
        {uncapped ? (
          <span className="text-muted">Uncapped</span>
        ) : (
          <>
            <span className={cn('font-mono-tabular text-ink', strong && 'font-semibold')}>{formatCapMoney(node.effectiveLimitUsd)}</span>
            <span className={cn('block font-mono-tabular text-caption', left.over ? 'font-medium text-status-blocked' : 'text-muted')}>
              {left.over ? left.text : `${left.text} left`}
            </span>
            {node.activeTopupUsd > 0 ? (
              <span className="mt-0.5 flex flex-col items-end gap-0.5">
                <span className="text-caption text-positive">+{formatCapMoney(node.activeTopupUsd)} top-up</span>
                {expiringTopUp ? (
                  <span
                    data-testid={`budget-topup-expiring-${nodeId(kind, node)}`}
                    title={`Temporary top-up ends ${shortDay(expiringTopUp.expiresAt)}`}
                    className="inline-flex h-[18px] items-center gap-1 rounded-full border border-status-alert-border bg-warn-soft px-1.5 text-caption font-medium text-warn whitespace-nowrap"
                  >
                    <Clock className="size-3 shrink-0" strokeWidth={2} aria-hidden="true" />
                    Ends {shortDay(expiringTopUp.expiresAt)}
                  </span>
                ) : null}
              </span>
            ) : null}
          </>
        )}
      </td>
      <td className="text-right whitespace-nowrap">
        {context.forecasts === null && !context.failed ? (
          <Skeleton className="ml-auto h-4 w-14" />
        ) : context.forecasts && node.monthlySpendUsd > 0 && !context.forecasts.byScope.has(scopeKey(kind, nodeId(kind, node))) ? (
          <NotVisible />
        ) : cap.projectedEndUsd === null ? (
          <span className="text-caption text-muted" title="Requires at least 2 days of spend history to project">
            —
          </span>
        ) : (
          <span className={cn('font-mono-tabular', over ? 'font-semibold text-status-blocked' : 'text-ink')}>{formatMoney(cap.projectedEndUsd)}</span>
        )}
      </td>
      <td className="whitespace-nowrap max-sm:hidden">
        <DaysLeftStatus kind={kind} node={node} context={context} />
      </td>
    </>
  );
}

function DaysLeftStatus({ kind, node, context }: { kind: BudgetKind; node: BudgetNode; context: RowContext }) {
  const cap = toCap(kind, node, context.forecasts);
  if (context.forecasts === null && !context.failed && node.active && cap.capUsd) return <Skeleton className="h-[22px] w-24 rounded-full" />;
  const status = capStatus(cap, node, cap.projectedEndUsd !== null);
  const daysLeft = computeDaysLeft(kind, node, context.forecasts);

  if (node.active && cap.stopsOn && daysLeft !== null && daysLeft > 0 && node.policy.enforcementMode !== 'shadow') {
    return (
      <div>
        <Chip tone={daysLeft <= 3 ? 'bad' : 'hot'} icon={Clock} title={status.title}>
          {daysLeft}d left
        </Chip>
        <span className="mt-0.5 block text-caption text-muted">Exhausts {shortDay(cap.stopsOn)}</span>
      </div>
    );
  }

  return (
    <Chip tone={status.tone} icon={MARKS[status.mark]} title={status.title}>
      {status.label}
    </Chip>
  );
}

/** On a phone the status sits under the name, because the other columns need scrolling. */
const PhoneStatus = (props: Parameters<typeof DaysLeftStatus>[0]) => (
  <div className="mt-1.5 sm:hidden">
    <DaysLeftStatus {...props} />
  </div>
);

function PeopleLink({ count, params }: { count: number; params?: RouteParams }) {
  return (
    <Link
      to={{ page: 'budgets', view: 'users', params }}
      className="relative rounded text-muted underline-offset-2 hover:text-plot hover:underline max-sm:before:absolute max-sm:before:-inset-y-3.5 max-sm:before:inset-x-0 max-sm:before:content-['']"
    >
      {pluralize(count, 'person', 'people')}
    </Link>
  );
}

function Actions({ name, editTestId, onEdit, items, menuTestId }: { name: string; editTestId: string; onEdit?: () => void; items: readonly MenuItem[]; menuTestId: string }) {
  return (
    <td className="text-right whitespace-nowrap">
      <div className="inline-flex items-center justify-end gap-1">
        {onEdit ? (
          <button type="button" data-testid={editTestId} aria-label={`Edit cap for ${name}`} onClick={onEdit} className="ledger-btn-secondary ledger-btn-sm">
            Edit cap
          </button>
        ) : null}
        <MenuButton icon label={`Actions for ${name}`} items={items} testId={menuTestId} />
      </div>
    </td>
  );
}

const Dot = ({ color }: { color: string }) => <span aria-hidden="true" style={{ background: color }} className="size-2 shrink-0 rounded-[3px]" />;

/** The organization, its units and their teams, each with its trend, cap and likely month end. */
export function BudgetTable({
  org,
  rootKind = 'org',
  showOrgRow = true,
  rows,
  showArchived,
  onToggle,
  orgActions,
  unitActions,
  teamActions,
  empty,
  ...context
}: RowContext & {
  org: OrgNode;
  rootKind?: BudgetKind;
  showOrgRow?: boolean;
  rows: readonly UnitRow[];
  showArchived: boolean;
  onToggle: (unitId: string) => void;
  orgActions: { items: readonly MenuItem[]; onEdit?: () => void };
  unitActions: (bu: BusinessUnitNode) => { items: readonly MenuItem[]; onEdit?: () => void };
  teamActions: (team: TeamNode, bu: BusinessUnitNode) => { items: readonly MenuItem[]; onEdit?: () => void };
  /** Shown under the organization when no unit is left. */
  empty?: ReactNode;
}) {
  useColorVersion();
  const [sort, setSort] = useState<{ key: BudgetSortKey; dir: SortDirection } | null>(null);

  const toggleSort = (key: BudgetSortKey) => {
    setSort((prev) =>
      prev && prev.key === key
        ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: DEFAULT_SORT_DIR[key] },
    );
  };
  const sortedDir = (key: BudgetSortKey): SortDirection | null => (sort?.key === key ? sort.dir : null);

  const displayRows = useMemo(
    () => sortBudgetUnitRows(rows, sort, context.forecasts),
    [rows, sort, context.forecasts],
  );

  const unitRow = 'bg-head/60';
  const hideUnitRows = rootKind === 'team';
  return (
    <>
      <Table
        label="Budgets of business units and teams"
        minWidth={780}
        bare
        className={cn(
          '[&_td]:px-2! [&_th]:px-2! [&_tr>:first-child]:pl-3.5! [&_tr>:last-child]:pr-3.5!',
          Boolean(empty) && 'rounded-b-none',
        )}
      >
        <thead>
          <tr>
            <Th sorted={sortedDir('name')} onSort={() => toggleSort('name')}>
              Name
            </Th>
            <Th className="max-sm:hidden">Trend</Th>
            <Th align="right" sorted={sortedDir('spent')} onSort={() => toggleSort('spent')}>
              Spent
            </Th>
            <Th className="w-[12%] min-w-[92px]" sorted={sortedDir('utilization')} onSort={() => toggleSort('utilization')}>
              Utilization
            </Th>
            <Th align="right" sorted={sortedDir('cap')} onSort={() => toggleSort('cap')}>
              Cap
            </Th>
            <Th align="right" title="Projected month-end" sorted={sortedDir('projected')} onSort={() => toggleSort('projected')}>
              Projected
            </Th>
            <Th className="max-sm:hidden" sorted={sortedDir('days_left')} onSort={() => toggleSort('days_left')}>
              Days left
            </Th>
            <Th>
              <span className="sr-only">Actions</span>
            </Th>
          </tr>
        </thead>
        <tbody>
          {rootKind === 'org' && showOrgRow ? (
            <tr data-testid={`budget-row-org-${org.orgId}`}>
              <td>
                <div className="flex flex-wrap items-center gap-1.5">
                  <p className="font-semibold text-ink">{org.name}</p>
                  <PolicyPills kind="org" node={org} />
                </div>
                <p className={CAPTION}>
                  {org.costCenter ? `${org.costCenter} · ` : ''}
                  {pluralize(org.buCount, 'business unit')}, {pluralize(org.teamCount, 'team')}, <PeopleLink count={org.userCount} />
                </p>
                <PhoneStatus kind="org" node={org} context={context} />
              </td>
              <Figures kind="org" node={org} context={context} isRoot />
              <Actions name={org.name} editTestId="btn-edit-org-cap" onEdit={orgActions.onEdit} items={orgActions.items} menuTestId={`btn-org-menu-${org.orgId}`} />
            </tr>
          ) : null}

          {displayRows.map(({ bu, teams, open }) => {
            const actions = unitActions(bu);
            const teamCount = showArchived ? bu.teams.length : bu.teams.filter((t) => t.active).length;
            return (
              <Fragment key={bu.buId}>
                {!hideUnitRows ? (
                  <tr data-testid={`budget-row-bu-${bu.buId}`} className={unitRow}>
                    <td>
                      <div className="flex items-center gap-2">
                        {teams.length > 0 ? (
                          <button
                            type="button"
                            data-testid={`budget-toggle-bu-${bu.buId}`}
                            aria-expanded={open}
                            aria-label={`${open ? 'Collapse' : 'Expand'} ${bu.name}`}
                            onClick={() => onToggle(bu.buId)}
                            className="-ml-2 grid size-10 shrink-0 place-items-center rounded-md text-muted transition-colors hover:bg-well hover:text-ink sm:-ml-1.5 sm:size-7"
                          >
                            <ChevronRight className={cn('size-3.5 transition-transform duration-200', open && 'rotate-90')} strokeWidth={2} aria-hidden="true" />
                          </button>
                        ) : (
                          <span className="-ml-2 inline-block size-10 shrink-0 sm:-ml-1.5 sm:size-7" aria-hidden="true" />
                        )}
                        <Dot color={colorFor('unit', bu.buId)} />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="font-semibold whitespace-nowrap text-ink">{bu.name}</p>
                            <PolicyPills kind="unit" node={bu} />
                          </div>
                          <p className={CAPTION}>
                            {bu.costCenter ? `${bu.costCenter} · ` : ''}
                            {pluralize(teamCount, 'team')}, <PeopleLink count={bu.userCount} params={{ scopeType: 'bu', scopeId: bu.buId }} />
                          </p>
                          <PhoneStatus kind="unit" node={bu} context={context} />
                        </div>
                      </div>
                    </td>
                    <Figures kind="unit" node={bu} context={context} isRoot={rootKind === 'unit'} />
                    <Actions name={bu.name} editTestId={`btn-edit-bu-cap-${bu.buId}`} onEdit={actions.onEdit} items={actions.items} menuTestId={`btn-bu-menu-${bu.buId}`} />
                  </tr>
                ) : null}

                {open || hideUnitRows
                  ? teams.map((tm) => {
                      const own = teamActions(tm, bu);
                      const ended = Boolean(tm.expiresAt && Date.parse(tm.expiresAt) <= Date.now());
                      return (
                        <tr key={tm.teamId} data-testid={`budget-row-team-${tm.teamId}`} className="anim-fade">
                          <td>
                            <div className={hideUnitRows ? undefined : 'pl-[38px]'}>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <p className={cn('whitespace-nowrap text-ink', hideUnitRows && 'font-semibold')}>{tm.name}</p>
                                <PolicyPills kind="team" node={tm} />
                              </div>
                              <p className="text-caption text-muted">
                                {hideUnitRows ? `${bu.name} · ` : null}
                                <PeopleLink count={tm.userCount} params={{ scopeType: 'team', scopeId: tm.teamId }} />
                                {tm.expiresAt ? (
                                  <span className={ended ? 'text-status-blocked' : undefined}>
                                    {' · '}
                                    {ended ? 'Ended' : 'Ends'} {shortDay(tm.expiresAt)}
                                  </span>
                                ) : null}
                              </p>
                              <PhoneStatus kind="team" node={tm} context={context} />
                            </div>
                          </td>
                          <Figures kind="team" node={tm} context={context} isRoot={rootKind === 'team'} />
                          <Actions name={tm.name} editTestId={`btn-edit-team-cap-${tm.teamId}`} onEdit={own.onEdit} items={own.items} menuTestId={`btn-team-menu-${tm.teamId}`} />
                        </tr>
                      );
                    })
                  : null}
              </Fragment>
            );
          })}
        </tbody>
      </Table>
      {empty ? <div className="border-t border-line px-4 py-2">{empty}</div> : null}
    </>
  );
}
