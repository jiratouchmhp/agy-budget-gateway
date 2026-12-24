import { useMemo } from 'react';
import { describeBudgetSplit, type BusinessUnitNode, type OrgNode, type TeamNode } from '@agy/shared';
import { ArrowLeftRight, Wallet } from 'lucide-react';
import { pluralize } from '../../utils/format';
import { Card } from '../ui/Card';
import { NEUTRAL_COLOR, colorFor, useColorVersion } from '../ui/colors';
import { BudgetMap, formatMoney, formatPercentWhole, type BudgetBlock } from '../viz';

/** A block narrower than this share of the map cannot carry a readable label. */
const SMALL = 0.055;

const capOf = (n: { policy: { monthlyUncapped?: boolean }; effectiveLimitUsd: number }) => (n.policy.monthlyUncapped ? null : n.effectiveLimitUsd);
const sizeOf = (b: BudgetBlock) => b.capUsd ?? b.usedUsd;
const addUp = (blocks: readonly BudgetBlock[], pick: (b: BudgetBlock) => number) => blocks.reduce((sum, b) => sum + pick(b), 0);

/** Puts blocks that are too small to read together, so the map stays quick and readable with many teams. */
export function groupSmall(blocks: readonly BudgetBlock[], full: number, noun: [string, string], group: Pick<BudgetBlock, 'id' | 'color' | 'parentId'>): { shown: BudgetBlock[]; small: BudgetBlock[] } {
  const small = blocks.filter((b) => sizeOf(b) < full * SMALL);
  if (small.length < 2) return { shown: [...blocks], small: [] };
  const large = blocks.filter((b) => !small.includes(b));
  const words = large.length > 0 ? `${small.length} more ${noun[1]}` : pluralize(small.length, noun[0], noun[1]);
  return {
    shown: [
      ...large,
      { ...group, label: words, capUsd: small.every((b) => b.capUsd === null) ? null : addUp(small, (b) => b.capUsd ?? 0), usedUsd: addUp(small, (b) => b.usedUsd) },
    ],
    small,
  };
}

function teamBlocks(unit: BusinessUnitNode | undefined, distinctTeamColors = false): BudgetBlock[] {
  return (unit?.teams ?? [])
    .filter((t) => t.active)
    .map((t): BudgetBlock => ({
      id: t.teamId,
      parentId: t.buId,
      label: t.name,
      capUsd: capOf(t),
      usedUsd: t.monthlySpendUsd,
      color: distinctTeamColors ? colorFor('team', t.teamId) : colorFor('unit', t.buId),
      to: { page: 'budgets', params: { q: t.name } },
    }))
    .sort((a, b) => sizeOf(b) - sizeOf(a));
}

/** The budget the map is about, with what is inside it. A unit admin gets their unit and a team manager their team, because they cannot see the rest. */
export type BudgetRoot =
  | { kind: 'org'; node: OrgNode; units: readonly BusinessUnitNode[] }
  | { kind: 'unit'; node: BusinessUnitNode }
  | { kind: 'team'; node: TeamNode };

function buildLevels(org: OrgNode, units: readonly BusinessUnitNode[]): BudgetBlock[][] {
  const unitBlocks = units
    .map((u): BudgetBlock => ({ id: u.buId, label: u.name, capUsd: capOf(u), usedUsd: u.monthlySpendUsd, color: colorFor('unit', u.buId), to: { page: 'budgets', params: { q: u.name } } }))
    .sort((a, b) => sizeOf(b) - sizeOf(a));
  const teamsOf = (unitId: string) => teamBlocks(units.find((u) => u.buId === unitId));

  const full = Math.max(capOf(org) ?? 0, addUp(unitBlocks, sizeOf), 1e-9);
  const { shown, small } = groupSmall(unitBlocks, full, ['unit', 'units'], { id: 'small-units', color: NEUTRAL_COLOR });
  const teams = shown.flatMap((block) => {
    if (block.id !== 'small-units') return groupSmall(teamsOf(block.id), full, ['team', 'teams'], { id: `small-teams-${block.id}`, parentId: block.id, color: block.color }).shown;
    const inside = small.flatMap((u) => teamsOf(u.id));
    if (inside.length === 0) return [];
    return [{ id: 'small-units-teams', parentId: 'small-units', label: pluralize(inside.length, 'team'), color: NEUTRAL_COLOR, capUsd: addUp(inside, (b) => b.capUsd ?? 0), usedUsd: addUp(inside, (b) => b.usedUsd) }];
  });
  return [shown, teams].filter((level) => level.length > 0);
}

function levelsOf(root: BudgetRoot): BudgetBlock[][] {
  if (root.kind === 'org') return buildLevels(root.node, root.units);
  if (root.kind === 'team') return [];
  const teams = teamBlocks(root.node, true);
  const full = Math.max(capOf(root.node) ?? 0, addUp(teams, sizeOf), 1e-9);
  const { shown } = groupSmall(teams, full, ['team', 'teams'], { id: 'small-teams', color: NEUTRAL_COLOR });
  // With one level only, the blocks belong to the total and not to a block above.
  return shown.length > 0 ? [shown.map((b) => ({ ...b, parentId: undefined }))] : [];
}

/** Every cap drawn to scale: the organization, its units and their teams. */
export function BudgetMapCard({ root, onMove }: { root: BudgetRoot; onMove?: () => void }) {
  const colorVersion = useColorVersion();
  const levels = useMemo(() => levelsOf(root), [root, colorVersion]);
  const table = useMemo(() => {
    const row = (name: string, cap: number | null, used: number, below = '') => [
      name,
      below,
      cap === null ? 'No cap' : formatMoney(cap),
      formatMoney(used),
      cap === null || cap <= 0 ? '' : formatPercentWhole((100 * used) / cap),
    ];
    return {
      columns: ['Budget', { label: 'Part of', align: 'left' as const }, 'Cap', 'Used', 'Share used'],
      rows: [
        row(root.node.name, capOf(root.node), root.node.monthlySpendUsd),
        ...(root.kind === 'org' ? root.units : root.kind === 'unit' ? [root.node] : []).flatMap((u) => [
          ...(root.kind === 'org' ? [row(u.name, capOf(u), u.monthlySpendUsd, root.node.name)] : []),
          ...u.teams.filter((t) => t.active).map((t) => row(t.name, capOf(t), t.monthlySpendUsd, u.name)),
        ]),
      ],
    };
  }, [root]);
  const compared = root.kind === 'org' ? root.units : root.kind === 'unit' ? root.node.teams.filter((t) => t.active) : [];

  return (
    <Card
      icon={Wallet}
      title={root.kind === 'team' ? 'Team budget' : 'Budget split'}
      finding={describeBudgetSplit(compared.map((u) => ({ name: u.name, capUsd: capOf(u), usedUsd: u.monthlySpendUsd })))}
      info={root.kind === 'team' ? 'The colored part is already spent. Everyone in the team shares this cap.' : "Each block is as wide as its cap, and the colored part is already spent. Units sit under the organization and teams under their unit. Small caps are shown together. Select a block to find it in the list."}
      testId="budget-map-card"
      action={
        onMove ? (
          <button type="button" data-testid="btn-move-budget" onClick={onMove} className="ledger-btn-secondary">
            <ArrowLeftRight className="size-3.5 text-muted" strokeWidth={1.75} aria-hidden="true" />
            <span className="max-sm:sr-only">Move budget</span>
          </button>
        ) : undefined
      }
    >
      <BudgetMap
        label={`Monthly cap of ${root.node.name} and what is inside it`}
        total={{ label: root.kind === 'org' ? 'Organization cap' : `${root.node.name} cap`, capUsd: capOf(root.node), usedUsd: root.node.monthlySpendUsd }}
        levels={levels}
        table={table}
      />
    </Card>
  );
}
