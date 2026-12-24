import type { ChargebackReportResponse } from '@agy/shared';
import { ArrowLeftRight, Download, ReceiptText } from 'lucide-react';
import { Link } from '../../router';
import { cn } from '../../utils/cn';
import { formatPercent, formatUsdSubtitle } from '../../utils/format';
import { formatHumanDate } from '../finops/finopsFormat';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { linkClass } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import { formatMoney, formatPercentWhole } from '../viz';
import type { CostCentre } from './costCentres';

const right = 'text-right whitespace-nowrap font-mono-tabular';

function status(r: CostCentre, spent: boolean) {
  if (!spent) return null;
  if (r.budgetUsd === null) return <Chip>No cap</Chip>;
  if (r.row.allocationHealth === 'constrained') return <Chip tone="bad">Near limit</Chip>;
  if (r.likelyUsd !== null && r.likelyUsd > r.budgetUsd) return <Chip tone="warn">Will go over</Chip>;
  if (r.row.allocationHealth === 'under_utilized') return <Chip>Hardly used</Chip>;
  return <Chip tone="good">On track</Chip>;
}

/** The statement itself, one row per cost centre. */
export function StatementCard({
  rows,
  report,
  finished,
  mayAdjust,
  onRebalance,
  downloadHref,
}: {
  rows: readonly CostCentre[];
  report: ChargebackReportResponse;
  finished: boolean;
  mayAdjust: boolean;
  /** Left out when there is nothing to move, or no right to. */
  onRebalance?: () => void;
  downloadHref?: string;
}) {
  const spent = report.summary.totalActualSpendUsd > 0 || rows.some((r) => r.row.activeUsers > 0);
  const seats = spent && rows.some((r) => typeof r.row.paygVsSeatsSavingsUsd === 'number');
  const likely = !finished && rows.some((r) => r.likelyUsd !== null);
  const last = new Date(Date.parse(report.billingPeriodEnd) - 1).toISOString();
  return (
    <Card
      flush
      icon={ReceiptText}
      title="Statement"
      finding={`${formatHumanDate(report.billingPeriodStart, report.timezone)}–${formatHumanDate(last, report.timezone)}`}
      info={`Days are counted in the time zone ${report.timezone}. Extra budget is what was granted on top of the cap in this month.`}
      action={
        <span className="flex flex-wrap items-center gap-2">
          {onRebalance ? (
            <button type="button" data-testid="btn-open-rebalance-modal" onClick={onRebalance} className="ledger-btn-secondary ledger-btn-sm">
              <ArrowLeftRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Rebalance
            </button>
          ) : null}
          {downloadHref && rows.length > 0 ? (
            <a href={downloadHref} download className="ledger-btn-secondary ledger-btn-sm">
              <Download className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Download
            </a>
          ) : null}
        </span>
      }
      testId="cost-center-bva-table"
    >
      {rows.length === 0 ? (
        <EmptyArt size="sm" scene="list" title="No cost centers yet" detail="Add cost center codes in Budgets." />
      ) : (
        <Table bare label="Statement by cost center" minWidth={likely || seats ? 900 : 780}>
          <thead>
            <tr>
              <Th>Cost center</Th>
              <Th align="right">Budget</Th>
              <Th align="right">Extra budget</Th>
              <Th align="right">Spent</Th>
              {likely ? <Th align="right">Likely month end</Th> : null}
              <Th align="right">Difference</Th>
              {seats ? <Th align="right">Compared with seats</Th> : null}
              <Th>Status</Th>
              {mayAdjust ? (
                <Th align="right">
                  <span className="sr-only">Actions</span>
                </Th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const { row } = r;
              const saved = row.paygVsSeatsSavingsUsd;
              return (
                <tr key={r.id}>
                  <td>
                    <span className="flex items-center gap-2.5">
                      <span aria-hidden="true" style={{ background: r.color }} className="size-[9px] shrink-0 rounded-[3px]" />
                      <span>
                        <span className="block font-semibold whitespace-nowrap text-ink">{r.code ?? 'No cost center'}</span>
                        <span className="block text-caption text-muted">{r.name}</span>
                      </span>
                    </span>
                  </td>
                  <td title={formatUsdSubtitle(row.allocatedBudgetUsd, 0) ?? undefined} className={cn(right, 'text-ink')}>
                    {r.budgetUsd === null ? <span className="text-muted">No cap</span> : formatMoney(row.allocatedBudgetUsd)}
                  </td>
                  <td title={formatUsdSubtitle(row.topUpsGrantedUsd, 0) ?? undefined} className={cn(right, 'text-mid')}>
                    {row.topUpsGrantedUsd > 0 ? `+${formatMoney(row.topUpsGrantedUsd)}` : <span className="text-muted">None</span>}
                  </td>
                  <td title={formatUsdSubtitle(row.actualSpendUsd, 2) ?? undefined} className={right}>
                    <span className="font-semibold text-ink">{formatMoney(row.actualSpendUsd)}</span>
                    {row.utilizationPct !== null ? <span className="block text-caption text-muted">{row.utilizationPct < 1 ? formatPercentWhole((100 * row.actualSpendUsd) / (row.effectiveBudgetUsd || 1)) : formatPercent(row.utilizationPct)} used</span> : null}
                  </td>
                  {likely ? <td className={cn(right, 'text-mid')}>{r.likelyUsd === null ? <span className="text-muted">Not known</span> : formatMoney(r.likelyUsd)}</td> : null}
                  <td title={formatUsdSubtitle(row.varianceUsd, 0) ?? undefined} className={right}>
                    {r.budgetUsd === null ? (
                      <span className="text-muted">No cap</span>
                    ) : (
                      <span className={cn('font-medium', row.varianceUsd <= 0 ? 'text-good' : 'text-bad')}>
                        {formatMoney(Math.abs(row.varianceUsd))} {row.varianceUsd <= 0 ? 'left' : 'over'}
                      </span>
                    )}
                  </td>
                  {seats ? (
                    <td className={right}>
                      {typeof saved === 'number' ? (
                        <span title={formatUsdSubtitle(saved, 0) ?? undefined} className={cn('font-medium', saved >= 0 ? 'text-good' : 'text-hot')}>
                          {formatMoney(Math.abs(saved))} {saved >= 0 ? 'less' : 'more'}
                        </span>
                      ) : (
                        <span className="text-muted">Not set</span>
                      )}
                    </td>
                  ) : null}
                  <td>{status(r, spent)}</td>
                  {mayAdjust ? (
                    <td className="text-right">
                      <Link to={{ page: 'budgets' }} className={linkClass}>
                        Adjust
                      </Link>
                    </td>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
