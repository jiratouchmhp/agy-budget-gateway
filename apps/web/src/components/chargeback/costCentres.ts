import type { ChargebackReportResponse, CostCenterBvaRow, CostCentreOutlook, FinOpsDigestPayload, SeriesResponse } from '@agy/shared';
import { colorFor } from '../ui/colors';

export interface CostCentre extends CostCentreOutlook {
  id: string;
  /** The code, or nothing when the unit has none. */
  code: string | null;
  color: string;
  row: CostCenterBvaRow;
}

/** The rows of the statement with a name, a colour and, for a month that is still running, the likely finish. */
export function costCentresOf(
  report: ChargebackReportResponse,
  scope: { scopeType: 'org' | 'bu' | 'team'; scopeId: string },
  series: SeriesResponse | null,
  /** Only for the running month. */
  digest: FinOpsDigestPayload | null,
): CostCentre[] {
  const units = new Map((series?.spendByChild ?? []).filter((c) => c.scopeType === 'bu').map((c) => [c.scopeId, c]));
  return (report.costCenterRows ?? []).map((row) => {
    let likelyUsd: number | null = null;
    let runsOutOn: string | null = null;
    if (scope.scopeType === 'org') {
      const own = row.buIds.map((id) => units.get(id));
      const known = own.filter((c) => c && (c.projectedEndUsd !== null || c.totalUsd === 0));
      if (own.length > 0 && known.length === own.length && own.some((c) => c && c.projectedEndUsd !== null)) {
        likelyUsd = own.reduce((sum, c) => sum + (c?.projectedEndUsd ?? 0), 0);
      }
      if (own.length === 1) runsOutOn = own[0]?.stopsOn ?? null;
    } else if (digest && digest.projectedEomUsd > 0) {
      likelyUsd = digest.projectedEomUsd;
    }
    const code = row.costCenter && row.costCenter !== 'UNASSIGNED' ? row.costCenter : null;
    const hasCap = !(row.utilizationPct === null && row.effectiveBudgetUsd === 0);
    return {
      id: row.costCenter,
      code,
      name: row.buNames.join(', ') || code || 'No cost center',
      color: colorFor('unit', scope.scopeType === 'team' ? scope.scopeId : (row.buIds[0] ?? row.costCenter)),
      spentUsd: row.actualSpendUsd,
      budgetUsd: hasCap ? row.effectiveBudgetUsd : null,
      likelyUsd: likelyUsd !== null ? Math.max(likelyUsd, row.actualSpendUsd) : null,
      runsOutOn,
      row,
    };
  });
}
