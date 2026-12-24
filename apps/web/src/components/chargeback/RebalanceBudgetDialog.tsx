import { useMemo } from 'react';
import type { HierarchyTreeResponse } from '@agy/shared';
import { RebalanceBudgetDialog as UnifiedRebalanceBudgetDialog } from '../budgets/RebalanceBudgetDialog';
import type { FlatTeam } from '../budgets/budgetsUtils';

/**
 * Chargeback entry point for budget rebalancing.
 * Delegates to the unified `budgets/RebalanceBudgetDialog` so headroom validation
 * stays strictly aligned against base `policy.monthlyUsdLimit - monthlySpendUsd`.
 */
export function RebalanceBudgetDialog({
  tree,
  onClose,
  onApplied,
}: {
  tree: HierarchyTreeResponse | null;
  onClose: () => void;
  onApplied: () => void;
}) {
  const units = useMemo(() => tree?.organizations?.[0]?.businessUnits ?? [], [tree]);
  const teams = useMemo<FlatTeam[]>(
    () =>
      units.flatMap((bu) =>
        bu.teams.map((t) => ({
          ...t,
          buName: bu.name,
        })),
      ),
    [units],
  );

  return (
    <UnifiedRebalanceBudgetDialog
      open
      onClose={onClose}
      onApplied={onApplied}
      units={units}
      teams={teams}
      defaultLevel="bu"
    />
  );
}
