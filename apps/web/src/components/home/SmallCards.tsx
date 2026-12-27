import { Cpu, Sparkle } from 'lucide-react';
import {
  describeLargestShare,
  describeSavings,
  type HomeSummaryResponse,
} from '@agy/shared';
import { Link } from '../../router';
import { canOpenPage } from '../../routes';
import { useSession } from '../../session';
import { reconcileDisplayParts } from '../finops/finopsFormat';
import { ModelVendorIcon } from '../icons/BrandIcons';
import { BarList } from '../ui/Bars';
import { Card, type CardProps } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { linkClass } from '../ui/Page';
import { GaugeChart, formatMoney } from '../viz';

type Span = CardProps['span'];
const MODELS_SHOWN = 5;

export function ModelsCard({ home, span, wide }: { home: HomeSummaryResponse; span: Span; wide?: boolean }) {
  const { access } = useSession();
  const total = home.spend.totalUsd;
  const shown = home.models.slice(0, home.models.length === MODELS_SHOWN + 1 ? MODELS_SHOWN + 1 : MODELS_SHOWN);
  const rest = home.models.slice(shown.length);
  const share = (usd: number) => {
    const pct = total > 0 ? (100 * usd) / total : 0;
    return pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`;
  };
  const restUsd = rest.reduce((n, m) => n + m.totalUsd, 0);
  return (
    <Card
      span={span}
      wide={wide}
      icon={Cpu}
      title="Models"
      finding={describeLargestShare(home.models.map((m) => ({ name: m.displayName, usd: m.totalUsd })), total)}
      action={
        canOpenPage('costs', access) ? (
          <Link to={{ page: 'costs' }} className={linkClass}>
            View costs
          </Link>
        ) : undefined
      }
      testId="home-models-card"
    >
      {shown.length === 0 ? (
        <EmptyArt size="sm" title="No model usage yet" />
      ) : (
        <>
          <BarList
            label="Spend by model"
            items={shown.map((m) => ({
              id: m.modelId,
              label: m.displayName,
              value: m.totalUsd,
              display: formatMoney(m.totalUsd),
              right: share(m.totalUsd),
              icon: <ModelVendorIcon provider={m.provider} size={14} />,
            }))}
          />
          {rest.length > 0 ? (
            <p className="mt-auto flex justify-between gap-3 border-t border-line pt-3 text-small text-mid">
              <span>{rest.length} more models</span>
              <span className="font-mono-tabular">
                <b className="font-semibold text-ink">{formatMoney(restUsd)}</b> {share(restUsd)}
              </span>
            </p>
          ) : null}
        </>
      )}
    </Card>
  );
}

export function SavingsCard({ home, span, wide }: { home: HomeSummaryResponse; span: Span; wide?: boolean }) {
  const { hitRatePct, targetPct } = home.cache;
  const items = reconcileDisplayParts(
    home.savings.totalMonthlyUsd,
    home.savings.items.map((it) => ({ ...it, usd: it.monthlyUsd })),
  );
  const sparseNoSavings = items.length === 0 && hitRatePct < 1 && home.spend.requestCount < 50;
  return (
    <Card
      span={span}
      wide={wide}
      icon={Sparkle}
      tone="good"
      title="Available savings"
      finding={
        describeSavings(home.savings.totalMonthlyUsd, items.length, formatMoney) ??
        (sparseNoSavings ? 'Not enough usage data to estimate savings.' : 'No optimization opportunities detected.')
      }
      action={
        <Link to={{ page: 'savings' }} className={linkClass}>
          Review
        </Link>
      }
      info={`Share of input tokens served from prompt cache. The marker shows the ${targetPct}% target.`}
      testId="home-savings-card"
    >
      <GaugeChart
        label="Prompt cache hit rate"
        value={hitRatePct}
        color="var(--good-fill)"
        marks={targetPct > 0 ? [{ value: targetPct, label: `${targetPct}%`, color: 'var(--good)' }] : []}
        height={156}
        centre={
          <>
            <span className="text-display font-semibold tracking-tight">{hitRatePct > 0 && hitRatePct < 1 ? '<1' : Math.round(hitRatePct)}%</span>
            <span className="text-small text-mid">cache hit rate</span>
          </>
        }
      />
      {items.length > 0 ? (
        <BarList
          className="mt-3"
          label="Estimated monthly savings"
          items={items.map((it) => ({
            id: it.id,
            label: it.label,
            value: it.usd,
            display: formatMoney(it.usd),
            color: 'var(--good-fill)',
          }))}
        />
      ) : null}
    </Card>
  );
}
