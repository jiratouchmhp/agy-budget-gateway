import { Fragment, type ReactNode } from 'react';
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

function Trend({ kind, node, cap, context }: { kind: BudgetKind; node: BudgetNode; cap: CapForecast; context: RowContext }) {
  const { forecasts, failed } = context;
  if (!forecasts) return failed ? <span className="text-caption text-muted">Not loaded</span> : <Skeleton className="h-7 w-[84px] min-[1400px]:w-[104px]" />;
  const values = forecasts.byScope.get(scopeKey(kind, nodeId(kind, node)))?.values ?? [];
  if (!values.some((v) => v > 0)) return node.monthlySpendUsd > 0 ? <NotVisible /> : <span className="text-caption text-muted">No use yet</span>;
  return (
    <span className="block w-[84px] min-[1400px]:w-[104px]">
      <Sparkline
        values={values}
        color={cap.stopsOn ? 'var(--bad-fill)' : kind === 'org' ? 'var(--viz-1)' : colorFor('unit', nodeId(kind, node))}
        label={`${node.name}, spend per day this month`}
      />
    </span>
  );
}

/** A unit admin sees the cap above their unit, but not how the rest of the organization spends. The same goes for a team manager. */
const NotVisible = () => (
  <span className="text-muted" title="Your role does not show spend by day at this level">
    –<span className="sr-only">Not shown for your role</span>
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
  return (
    <>
      <td className="max-sm:hidden">
        <Trend kind={kind} node={node} cap={cap} context={context} />
      </td>
      <td>
        <p className="mb-1.5 text-caption whitespace-nowrap text-muted">
          <span
            data-total-usd={isRoot ? node.monthlySpendUsd : undefined}
            title={formatUsdSubtitle(node.monthlySpendUsd, 2) ?? undefined}
            className="font-mono-tabular font-semibold text-ink"
          >
            {formatMoney(node.monthlySpendUsd)}
          </span>
          {usedPct === null ? null : ` · ${formatPercentWhole(usedPct)}`}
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
          <span className="text-muted">No cap</span>
        ) : (
          <>
            <span className={cn('font-mono-tabular text-ink', strong && 'font-semibold')}>{formatCapMoney(node.effectiveLimitUsd)}</span>
            <span className={cn('block font-mono-tabular text-caption', left.over ? 'font-medium text-status-blocked' : 'text-muted')}>
              {left.over ? left.text : `${left.text} left`}
            </span>
            {node.activeTopupUsd > 0 ? <span className="block text-caption text-positive">+{formatCapMoney(node.activeTopupUsd)} extra</span> : null}
          </>
        )}
      </td>
      <td className="text-right whitespace-nowrap">
        {context.forecasts === null && !context.failed ? (
          <Skeleton className="ml-auto h-4 w-14" />
        ) : context.forecasts && node.monthlySpendUsd > 0 && !context.forecasts.byScope.has(scopeKey(kind, nodeId(kind, node))) ? (
          <NotVisible />
        ) : cap.projectedEndUsd === null ? (
          <span className="text-caption text-muted" title="A forecast needs spend on at least two earlier days">
            {node.monthlySpendUsd > 0 ? 'Too early' : '–'}
          </span>
        ) : (
          <span className={cn('font-mono-tabular', over ? 'font-semibold text-status-blocked' : 'text-ink')}>{formatMoney(cap.projectedEndUsd)}</span>
        )}
      </td>
      <td className="whitespace-nowrap max-sm:hidden">
        <Status kind={kind} node={node} context={context} />
      </td>
    </>
  );
}

function Status({ kind, node, context }: { kind: BudgetKind; node: BudgetNode; context: RowContext }) {
  const cap = toCap(kind, node, context.forecasts);
  if (context.forecasts === null && !context.failed && node.active && cap.capUsd) return <Skeleton className="h-[22px] w-24 rounded-full" />;
  const status = capStatus(cap, node, cap.projectedEndUsd !== null);
  return (
    <Chip tone={status.tone} icon={MARKS[status.mark]} title={status.title}>
      {status.label}
    </Chip>
  );
}

/** On a phone the status sits under the name, because the other columns need scrolling. */
const PhoneStatus = (props: Parameters<typeof Status>[0]) => (
  <div className="mt-1.5 sm:hidden">
    <Status {...props} />
  </div>
);

function PeopleLink({ count, params }: { count: number; params?: RouteParams }) {
  return (
    <Link
      to={{ page: 'people', params }}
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
  const unitRow = 'bg-head/60';
  const hideUnitRows = rootKind === 'team';
  return (
    <>
      <Table label="Budgets of units and teams" minWidth={760} bare className={cn('max-[1399px]:[&_td]:px-2! max-[1399px]:[&_th]:px-2! max-[1399px]:[&_tr>:first-child]:pl-3.5!', Boolean(empty) && 'rounded-b-none')}>
        <thead>
          <tr>
            <Th>Name</Th>
            <Th className="max-sm:hidden">Trend</Th>
            <Th className="w-[19%] min-w-[128px]">Used</Th>
            <Th align="right">Cap</Th>
            <Th align="right">Likely month end</Th>
            <Th className="max-sm:hidden">Status</Th>
            <Th>
              <span className="sr-only">Actions</span>
            </Th>
          </tr>
        </thead>
        <tbody>
          {rootKind === 'org' && showOrgRow ? (
            <tr data-testid={`budget-row-org-${org.orgId}`}>
              <td>
                <p className="font-semibold text-ink">{org.name}</p>
                <p className={CAPTION}>
                  {org.costCenter ? `${org.costCenter} · ` : ''}
                  {pluralize(org.buCount, 'unit')}, {pluralize(org.teamCount, 'team')}, <PeopleLink count={org.userCount} />
                </p>
                <PhoneStatus kind="org" node={org} context={context} />
              </td>
              <Figures kind="org" node={org} context={context} isRoot />
              <Actions name={org.name} editTestId="btn-edit-org-cap" onEdit={orgActions.onEdit} items={orgActions.items} menuTestId={`btn-org-menu-${org.orgId}`} />
            </tr>
          ) : null}

          {rows.map(({ bu, teams, open }) => {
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
                          <p className="font-semibold whitespace-nowrap text-ink">{bu.name}</p>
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
                              <p className={cn('whitespace-nowrap text-ink', hideUnitRows && 'font-semibold')}>{tm.name}</p>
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
