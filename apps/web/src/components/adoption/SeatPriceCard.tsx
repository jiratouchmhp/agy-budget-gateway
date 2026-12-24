import { Armchair, Settings } from 'lucide-react';
import type { ExtendedTokenUsageAnalyticsResponse } from '../../api/client';
import { Link } from '../../router';
import { canOpenPage } from '../../routes';
import { useSession } from '../../session';
import { BarList } from '../ui/Bars';
import { Card } from '../ui/Card';
import { linkClass } from '../ui/Page';
import { formatMoney } from '../viz';

/** What the same people would have cost with a price per seat. Only when someone has entered a real seat price. */
export function SeatPriceCard({ data }: { data: ExtendedTokenUsageAnalyticsResponse }) {
  const { access } = useSession();
  const { roi, summary, adoption } = data;
  const active = adoption?.activeUsersCount ?? summary.activeUsersCount;
  const maySet = canOpenPage('settings', access);
  const seats = roi?.equivalentSeatCostUsd;
  const less = roi?.paygVsSeatsSavingsUsd;

  if (roi && summary.requestCount > 0 && active > 0 && roi.seatBenchmarkUsdPerUser > 0 && typeof seats === 'number' && typeof less === 'number') {
    return (
      <Card
        span={12}
        icon={Armchair}
        tone={less >= 0 ? 'good' : 'warn'}
        title="Compared with a price per seat"
        finding={`You paid **${formatMoney(Math.abs(less))} ${less >= 0 ? 'less' : 'more'}** than seats would have cost.`}
        info={`${formatMoney(roi.seatBenchmarkUsdPerUser)} a month for each of the ${active.toLocaleString('en-US')} active people, for the part of the month that has passed.`}
        action={
          maySet ? (
            <Link to={{ page: 'settings' }} className={linkClass}>
              Change seat price
            </Link>
          ) : undefined
        }
        testId="seat-price-comparison-card"
      >
        <BarList
          label="What you paid next to the price of seats"
          items={[
            { id: 'paid', label: 'What you paid', value: summary.totalUsd, display: formatMoney(summary.totalUsd), color: 'var(--viz-1)' },
            { id: 'seats', label: `Seats for ${active.toLocaleString('en-US')} people`, value: seats, display: formatMoney(seats), color: 'var(--viz-0)' },
          ]}
        />
      </Card>
    );
  }
  return (
    <div data-testid="seat-price-settings-hint" className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-small text-mid">
      <Settings className="size-4 text-muted" strokeWidth={1.75} aria-hidden="true" />
      <span>Compare with seats?</span>
      {maySet ? (
        <Link to={{ page: 'settings' }} className={linkClass}>
          Set seat price
        </Link>
      ) : (
        <span>Ask an admin to set a seat price.</span>
      )}
    </div>
  );
}
