import { useMemo } from 'react';
import type { CommitmentType, ScopeType } from '@agy/shared';
import { Handshake } from 'lucide-react';
import type { EnrichedCommitmentPool } from '../../api/client';
import { Link } from '../../router';
import { cn } from '../../utils/cn';
import { Figure } from '../finops/parts';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { linkClass } from '../ui/Page';
import { formatMoney, formatPercentWhole } from '../viz';
import { computeCommitmentBreakeven } from './plan';

const POOL_SHORT_TYPE: Record<CommitmentType, string> = {
  gcp_cud: 'CUD',
  provisioned_throughput_gsu: 'GSU',
  enterprise_commit: 'Commit',
};

function clampPct(v: number): number {
  return Math.max(0, Math.min(100, v));
}

/**
 * Compares current and simulated monthly run-rates against active CUD/GSU commitment pools,
 * highlighting breakeven utilization and net commitment savings vs on-demand spend.
 * Returns null gracefully when there are no active commitments.
 */
export function CommitmentBreakevenPanel({
  commitments,
  baselineMonthlyUsd,
  simulatedMonthlyUsd,
  scopeType,
}: {
  commitments: readonly EnrichedCommitmentPool[];
  baselineMonthlyUsd: number;
  simulatedMonthlyUsd: number;
  scopeType: ScopeType;
}) {
  const analysis = useMemo(
    () =>
      computeCommitmentBreakeven(
        commitments,
        baselineMonthlyUsd,
        simulatedMonthlyUsd,
        scopeType,
      ),
    [commitments, baselineMonthlyUsd, simulatedMonthlyUsd, scopeType],
  );

  if (!analysis) return null;

  const tone: 'good' | 'warn' | 'bad' =
    analysis.status === 'optimal'
      ? 'good'
      : analysis.status === 'under_committed_headroom'
        ? 'warn'
        : 'bad';

  const findingText =
    analysis.status === 'optimal'
      ? `Simulated pace stays at **${formatPercentWhole(analysis.simulatedUtilizationPct)}** — keeps full **${formatMoney(analysis.simulatedNetSavingsUsd)} / mo** discount.`
      : analysis.status === 'under_committed_headroom'
        ? `Simulated pace (**${formatPercentWhole(analysis.simulatedUtilizationPct)}**) stays above **${analysis.breakevenUtilizationPct.toFixed(0)}% breakeven**, with ${formatMoney(analysis.simulatedIdleUsd)} unused.`
        : `Simulated pace (**${formatPercentWhole(analysis.simulatedUtilizationPct)}**) dips below **${analysis.breakevenUtilizationPct.toFixed(0)}% breakeven** (${formatMoney(Math.abs(analysis.simulatedNetSavingsUsd))} / mo shortfall).`;

  const simBarColor =
    analysis.status === 'optimal'
      ? 'var(--good-fill)'
      : analysis.status === 'under_committed_headroom'
        ? 'var(--warn-fill)'
        : 'var(--bad-fill)';

  const netLabel =
    analysis.simulatedNetSavingsUsd >= 0
      ? `+${formatMoney(analysis.simulatedNetSavingsUsd)}`
      : `−${formatMoney(Math.abs(analysis.simulatedNetSavingsUsd))}`;

  return (
    <Card
      span={5}
      wide
      icon={Handshake}
      tone={tone}
      title="Commitment breakeven"
      finding={findingText}
      info="Compares your current and simulated monthly run-rate against active CUD, GSU, and enterprise commitment pools. Breakeven utilization equals 100% minus the commitment discount rate — below that point, unused commitment costs more than the discount saves."
      action={
        <Link to={{ page: 'chargeback' }} className={linkClass}>
          Commitments
        </Link>
      }
      testId="savings-commitment-breakeven"
    >
      <div className="flex flex-1 flex-col gap-4">
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          <Figure
            label="Breakeven"
            value={`${analysis.breakevenUtilizationPct.toFixed(0)}%`}
            note={`${formatMoney(analysis.breakevenSpendUsd)} / mo floor`}
          />
          <Figure
            label="Simulated use"
            value={formatPercentWhole(analysis.simulatedUtilizationPct)}
            note={`vs ${formatPercentWhole(analysis.currentUtilizationPct)} now`}
            tone={tone}
          />
          <Figure
            label="Net commitment"
            value={netLabel}
            note={`${analysis.weightedDiscountPct.toFixed(0)}% avg discount`}
            tone={analysis.simulatedNetSavingsUsd >= 0 ? 'good' : 'bad'}
          />
        </div>

        {/* Aggregate utilization meter with explicit breakeven and current-pace markers */}
        <div>
          <div className="mb-1.5 flex items-baseline justify-between gap-2 text-caption">
            <span className="font-medium text-ink">
              Active pool utilization ({formatMoney(analysis.totalCommitmentUsd)} / mo committed)
            </span>
            <span className="font-mono-tabular text-mid">
              {formatMoney(analysis.simulatedRunRateUsd)} simulated
            </span>
          </div>
          <div
            role="meter"
            aria-label={`Simulated commitment utilization ${Math.round(analysis.simulatedUtilizationPct)}% against ${Math.round(analysis.breakevenUtilizationPct)}% breakeven`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(clampPct(analysis.simulatedUtilizationPct))}
            className="relative h-5 w-full rounded-lg bg-well"
          >
            {/* Current pace ghost fill */}
            <span
              aria-hidden="true"
              style={{ width: `${clampPct(analysis.currentUtilizationPct)}%` }}
              className="absolute inset-y-0 left-0 rounded-lg bg-line-strong/45 transition-[width] duration-300"
            />
            {/* Simulated pace active fill */}
            <span
              aria-hidden="true"
              style={{
                width: `${clampPct(analysis.simulatedUtilizationPct)}%`,
                backgroundColor: simBarColor,
              }}
              className="anim-grow-x absolute inset-y-0 left-0 rounded-lg transition-[width,background-color] duration-300"
            />
            {/* Breakeven vertical threshold marker */}
            <span
              aria-hidden="true"
              title={`Breakeven: ${analysis.breakevenUtilizationPct.toFixed(0)}%`}
              style={{ left: `${clampPct(analysis.breakevenUtilizationPct)}%` }}
              className="absolute -inset-y-1 w-[2.5px] -translate-x-1/2 rounded-full bg-secondary-ink ring-2 ring-card"
            />
          </div>
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-caption text-muted">
            <span>
              Breakeven line at{' '}
              <strong className="font-mono-tabular font-semibold text-ink">
                {analysis.breakevenUtilizationPct.toFixed(0)}%
              </strong>
            </span>
            <span>
              {analysis.simulatedOverageUsd > 0
                ? `${formatMoney(analysis.simulatedOverageUsd)} on-demand overage`
                : `${formatMoney(analysis.simulatedIdleUsd)} unused commitment`}
            </span>
          </div>
        </div>

        {/* Per-pool compact breakdown (up to 4 active pools) */}
        <ul className="divide-y divide-line border-t border-line">
          {analysis.pools.slice(0, 4).map((pool) => {
            const below = pool.simulatedUtilizationPct < pool.breakevenUtilizationPct;
            return (
              <li key={pool.commitmentId} className="py-2.5 last:pb-0">
                <div className="flex items-center justify-between gap-2 text-small">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate font-medium text-ink" title={pool.name}>
                      {pool.name}
                    </span>
                    <Chip tone="plain">
                      {POOL_SHORT_TYPE[pool.commitmentType]}
                    </Chip>
                  </div>
                  <span
                    className={cn(
                      'shrink-0 font-mono-tabular font-semibold',
                      below
                        ? 'text-bad'
                        : pool.simulatedUtilizationPct >= 99.5
                          ? 'text-good'
                          : 'text-warn',
                    )}
                  >
                    {formatPercentWhole(pool.simulatedUtilizationPct)}
                  </span>
                </div>
                <div className="mt-0.5 flex items-center justify-between gap-2 text-caption text-muted">
                  <span>
                    {formatMoney(pool.monthlyCommitmentUsd)}/mo · {pool.discountPct}% off · breakeven{' '}
                    {pool.breakevenUtilizationPct.toFixed(0)}%
                  </span>
                  <span className="font-mono-tabular">
                    {pool.simulatedNetSavingsUsd >= 0
                      ? `+${formatMoney(pool.simulatedNetSavingsUsd)}`
                      : `−${formatMoney(Math.abs(pool.simulatedNetSavingsUsd))}`}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>

        {analysis.scopeNote ? (
          <p className="mt-auto text-caption text-muted">{analysis.scopeNote}</p>
        ) : null}
      </div>
    </Card>
  );
}
