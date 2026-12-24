import type { CommitmentType } from '@agy/shared';
import { Handshake, Plus, Tags, Trash2 } from 'lucide-react';
import type { EnrichedCommitmentPool, EnrichedRateCardEntry, ListCommitmentsResponse } from '../../api/client';
import { formatModelRate } from '../../utils/format';
import { formatHumanDate } from '../finops/finopsFormat';
import { Figure, Loaded } from '../finops/parts';
import type { Request } from '../finops/useRequest';
import { ModelVendorIcon } from '../icons/BrandIcons';
import { CapMeter } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { formatMoney, formatPercentWhole } from '../viz';

const TYPES: Record<CommitmentType, string> = {
  gcp_cud: 'Committed use discount',
  provisioned_throughput_gsu: 'Reserved throughput',
  enterprise_commit: 'Enterprise commit',
};

/** Amounts the company agreed to spend each month, and how much of them is used. */
export function CommitmentsCard({
  request,
  mayEdit,
  onAdd,
  onRemove,
}: {
  request: Request<ListCommitmentsResponse>;
  mayEdit: boolean;
  onAdd: () => void;
  onRemove: (pool: EnrichedCommitmentPool) => void;
}) {
  const s = request.data?.summary;
  const any = (request.data?.commitments ?? []).length > 0;
  return (
    <Card
      span={6}
      icon={Handshake}
      title="Commitments"
      finding={any && s ? `**${formatPercentWhole(s.overallUtilizationPct)}** used this month.` : null}
      info="Spend you agreed on with a vendor, such as a committed use discount. The bar compares it with the use of this month."
      action={
        mayEdit ? (
          <button type="button" data-testid="btn-add-commitment" onClick={onAdd} className="ledger-btn-secondary ledger-btn-sm">
            <Plus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            Add commitment
          </button>
        ) : undefined
      }
      testId="commitments-rate-cards-section"
    >
      <Loaded request={request} what="Commitments" height={200}>
        {({ commitments, summary }) =>
          (commitments ?? []).length === 0 ? (
            <EmptyArt size="sm" scene="list" title="No commitments yet" />
          ) : (
            <>
              <ul className="grid gap-4">
                {commitments.map((pool) => (
                  <li key={pool.commitmentId} data-testid={`commitment-row-${pool.commitmentId}`}>
                    <div className="flex items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="text-small font-semibold text-ink">{pool.name}</p>
                        <p className="text-caption text-muted">
                          {TYPES[pool.commitmentType]}
                          {pool.discountPct > 0 ? `, ${pool.discountPct}% off` : ''}
                        </p>
                      </div>
                      <p className="text-small whitespace-nowrap text-mid">
                        <strong className="font-mono-tabular font-semibold text-ink">{formatMoney(pool.realizedSpendUsd)}</strong> of {formatMoney(pool.monthlyCommitmentUsd)}
                      </p>
                      {mayEdit ? (
                        <button
                          type="button"
                          aria-label={`Remove commitment ${pool.name}`}
                          onClick={() => onRemove(pool)}
                          className="-mt-1.5 -mr-1 grid size-10 shrink-0 place-items-center rounded-lg text-muted hover:bg-bad-soft hover:text-bad sm:size-8"
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                    <CapMeter size="lg" className="mt-2" label={pool.name} usedPct={pool.utilizationPct} thresholds={null} color="var(--viz-1)" />
                    <p className="mt-1.5 text-caption text-muted">
                      {pool.overageUsd > 0 ? `${formatMoney(pool.overageUsd)} above the commitment` : `${formatMoney(pool.idleWasteUsd)} not used yet`}
                    </p>
                  </li>
                ))}
              </ul>
              <div className="mt-auto grid grid-cols-2 gap-2.5 pt-4">
                <Figure label="Committed each month" value={formatMoney(summary.totalMonthlyCommitmentUsd)} />
                <Figure label="Likely discount" value={formatMoney(summary.totalEstimatedDiscountSavingsUsd)} tone="good" />
              </div>
            </>
          )
        }
      </Loaded>
    </Card>
  );
}

/** Negotiated prices by model. */
export function RateCardsCard({ request, mayEdit, onAdd }: { request: Request<EnrichedRateCardEntry[]>; mayEdit: boolean; onAdd: () => void }) {
  return (
    <Card
      span={6}
      icon={Tags}
      title="Contracted prices"
      info="Your negotiated prices change the effective cost in the FOCUS 1.2 export from the day they start."
      action={
        mayEdit ? (
          <button type="button" data-testid="btn-add-rate-card" onClick={onAdd} className="ledger-btn-secondary ledger-btn-sm">
            <Plus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            Add price
          </button>
        ) : undefined
      }
    >
      <Loaded request={request} what="Contracted prices" height={200}>
        {(cards) =>
          cards.length === 0 ? (
            <EmptyArt size="sm" scene="list" title="List prices apply" />
          ) : (
            <ul className="-my-3 divide-y divide-line">
              {cards.slice(0, 8).map((c) => (
                <li key={c.pricingId} data-testid={`rate-card-row-${c.pricingId}`} className="flex items-start gap-3 py-3">
                  <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg border border-line bg-card">
                    <ModelVendorIcon modelId={c.modelId} size={15} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-small font-semibold text-ink">{c.displayName || c.modelId}</p>
                    <p className="text-small text-mid">
                      Input {formatModelRate(c.inputUsdPer1m)}, output {formatModelRate(c.outputUsdPer1m)}, from {formatHumanDate(c.effectiveFrom.slice(0, 10))}
                    </p>
                    {c.note ? <p className="text-caption text-muted">{c.note}</p> : null}
                  </div>
                  <Chip tone="good">{c.contractedDiscountPct}% off</Chip>
                  <span className="hidden pt-0.5 text-caption text-muted sm:block">{c.pricingCategory}</span>
                </li>
              ))}
            </ul>
          )
        }
      </Loaded>
    </Card>
  );
}
