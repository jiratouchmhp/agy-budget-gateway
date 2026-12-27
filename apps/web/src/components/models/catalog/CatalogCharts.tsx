import { useMemo, useState } from 'react';
import { describeCatalogPrices, describeCatalogSpend, type ModelCatalogEntry } from '@agy/shared';
import { CircleDollarSign, Target } from 'lucide-react';
import { Link } from '../../../router';
import { ModelVendorIcon } from '../../icons/BrandIcons';
import { BarList, Legend, SplitBar } from '../../ui/Bars';
import { colorFor } from '../../ui/colors';
import { Card } from '../../ui/Card';
import { EmptyArt } from '../../ui/EmptyArt';
import { Segmented } from '../../ui/KpiTabs';
import { LoadError, Skeleton, linkClass } from '../../ui/Page';
import { BubbleChart, formatCount, formatMoney } from '../../viz';
import { shortRate } from './modelText';
import type { ModelUsage, UsageByModel } from './useModelCatalog';

const RATES = [
  { id: 'output', label: 'Output', rate: (m: ModelCatalogEntry) => m.outputUsdPer1m },
  { id: 'input', label: 'Input', rate: (m: ModelCatalogEntry) => m.inputUsdPer1m },
  { id: 'cached', label: 'Cached', rate: (m: ModelCatalogEntry) => m.cachedInputUsdPer1m },
] as const;
type RateId = (typeof RATES)[number]['id'];
const FIRST = 7;
/** Below this many models, circles say less than bars. */
const FEW = 4;

/** Prices side by side, cheapest first. */
export function PriceCard({
  models,
  usage,
  span = 5,
}: {
  models: readonly ModelCatalogEntry[];
  usage: UsageByModel | null;
  span?: 5 | 7 | 12;
}) {
  const [kind, setKind] = useState<RateId>('output');
  const [all, setAll] = useState(false);
  const { rate, label } = RATES.find((r) => r.id === kind)!;

  const { shown, total, mostUsedId } = useMemo(() => {
    const on = models.filter((m) => m.enabled);
    const pool = on.length > 0 ? on : models;
    const requests = (m: ModelCatalogEntry) => usage?.get(m.modelId)?.requests ?? 0;
    const byUse = [...pool].sort((a, b) => requests(b) - requests(a));
    const byPrice = (list: readonly ModelCatalogEntry[]) => [...list].sort((a, b) => rate(a) - rate(b) || a.displayName.localeCompare(b.displayName));
    const sorted = byPrice(pool);
    // The cheapest, the dearest and then the ones people use most — deduplicated before slicing.
    const kept = [...new Set([sorted[0], sorted[sorted.length - 1], ...byUse].filter(Boolean))].slice(0, FIRST);
    return {
      shown: all || pool.length <= FIRST + 1 ? sorted : byPrice(kept),
      total: pool.length,
      mostUsedId: byUse[0] && requests(byUse[0]) > 0 ? byUse[0].modelId : null,
    };
  }, [models, usage, rate, all]);

  return (
    <Card
      span={span}
      icon={CircleDollarSign}
      title="Model token pricing"
      finding={describeCatalogPrices(
        shown.map((m) => ({ modelId: m.modelId, displayName: m.displayName, usdPer1m: rate(m) })),
        label.toLowerCase(),
        mostUsedId,
      )}
      info="List price in USD per 1 million tokens. Output is generated tokens; input is prompt tokens. Cached input is reused across prompts at a lower rate."
      testId="model-prices-card"
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <Segmented options={RATES} value={kind} onChange={setKind} label="Price for" />
        <span className="text-small text-muted">per 1M tokens</span>
      </div>
      <BarList
        label={`${label} price for 1 million tokens`}
        items={shown.map((m) => ({
          id: m.modelId,
          label: m.displayName,
          value: rate(m),
          display: shortRate(rate(m)),
          icon: <ModelVendorIcon provider={m.provider} size={14} />,
          color: 'var(--heat-4)',
        }))}
      />
      {total > FIRST + 1 ? (
        <button type="button" onClick={() => setAll((v) => !v)} className={`mt-4 self-start text-small ${linkClass}`}>
          {all ? 'Show fewer' : `Show all ${total}`}
        </button>
      ) : null}
    </Card>
  );
}

/** Which models take more of the money than of the work. */
export function SpendCard({
  models,
  usage,
  error,
  onRetry,
  canOpenTest,
  periodLabel,
  scopeLabel,
  span = 7,
}: {
  models: readonly ModelCatalogEntry[];
  usage: UsageByModel | null;
  error: string | null;
  onRetry: () => void;
  canOpenTest: boolean;
  periodLabel?: string;
  scopeLabel?: string;
  span?: 7 | 12;
}) {
  const points = useMemo(() => {
    const byId = new Map(models.map((m) => [m.modelId, m]));
    return [...(usage ?? [])]
      .filter(([, u]) => u.requests > 0 || u.spendUsd > 0)
      .map(([id, u]) => ({ id, ...u, displayName: byId.get(id)?.displayName ?? id, provider: byId.get(id)?.provider ?? 'custom_openai' }))
      .sort((a, b) => b.spendUsd - a.spendUsd);
  }, [models, usage]);
  const share = (n: number) => (n > 0 && n < 1 ? 'under 1%' : `${Number(n.toFixed(1))}%`);
  const periodText = periodLabel ?? 'This month';
  const contextLead = scopeLabel ? `${scopeLabel} · ${periodText}.` : `${periodText}.`;

  return (
    <Card
      span={span}
      icon={Target}
      title="Spend and requests"
      finding={usage && !error ? describeCatalogSpend(points) : null}
      info={
        points.length < FEW
          ? contextLead
          : `${contextLead} Each bubble represents a model sized by spend. Models above the diagonal account for a larger share of spend than requests.`
      }
      testId="model-spend-card"
    >
      {error ? (
        <LoadError what="Spend by model" detail={error} onRetry={onRetry} />
      ) : !usage ? (
        <Skeleton className="h-[424px]" />
      ) : points.length === 0 ? (
        <EmptyArt
          scene="chart"
          title={periodLabel ? `No requests recorded for ${periodLabel}` : 'No requests this month'}
          detail="Each model appears here after its first request."
          action={
            canOpenTest ? (
              <Link to={{ page: 'guardrails', view: 'simulator' }} className="ledger-btn-secondary">
                Policy simulator
              </Link>
            ) : null
          }
        />
      ) : points.length < FEW ? (
        <FewModels points={points} />
      ) : (
        <BubbleChart
          label="Share of requests against share of spend"
          height={384}
          xLabel="Share of requests"
          yLabel="Share of spend"
          fairLine
          points={points.map((p) => ({
            id: p.id,
            label: p.displayName,
            x: p.requestPct,
            y: p.spendPct,
            size: p.spendUsd,
            icon: <ModelVendorIcon provider={p.provider} size={14} />,
          }))}
          table={{
            columns: ['Model', 'Spend', 'Spend share', 'Requests', 'Request share'],
            rows: points.map((p) => [p.displayName, formatMoney(p.spendUsd), share(p.spendPct), formatCount(p.requests), share(p.requestPct)]),
          }}
        />
      )}
    </Card>
  );
}

const KINDS = [
  { id: 'input', label: 'Input' },
  { id: 'cached', label: 'Cached input' },
  { id: 'output', label: 'Output' },
  { id: 'thinking', label: 'Reasoning' },
] as const;

/** One to three models: what each cost, and what the money paid for. */
function FewModels({ points }: { points: ReadonlyArray<ModelUsage & { id: string; displayName: string; provider: string }> }) {
  const requests = points.reduce((sum, p) => sum + p.requests, 0);
  const spend = points.reduce((sum, p) => sum + p.spendUsd, 0);
  const parts = KINDS.map((k) => {
    const value = points.reduce((sum, p) => sum + p.costs[k.id], 0);
    return { ...k, value, color: colorFor('kind', k.id), display: formatMoney(value) };
  }).filter((p) => p.value > 0);
  return (
    <div className="flex flex-1 flex-col justify-around gap-6 py-2">
      <dl className="grid grid-cols-3 gap-4">
        {[
          { label: 'Spend', value: formatMoney(spend) },
          { label: 'Requests', value: formatCount(requests) },
          { label: 'Avg cost / request', value: requests > 0 ? formatMoney(spend / requests) : formatMoney(0) },
        ].map((f) => (
          <div key={f.label}>
            <dt className="text-small text-muted">{f.label}</dt>
            <dd className="mt-0.5 font-mono-tabular text-title font-semibold text-secondary-ink">{f.value}</dd>
          </div>
        ))}
      </dl>
      <BarList
        label="Spend by model"
        items={points.map((p) => ({
          id: p.id,
          label: p.displayName,
          value: p.spendUsd,
          display: formatMoney(p.spendUsd),
          right: `${formatCount(p.requests)} ${p.requests === 1 ? 'request' : 'requests'}`,
          icon: <ModelVendorIcon provider={p.provider} size={14} />,
        }))}
      />
      {parts.length > 0 ? (
        <div>
          <p className="mb-2 text-small text-ink">Spend by token type</p>
          <SplitBar parts={parts} label="Spend by token type" />
          <Legend className="mt-3" items={parts} />
        </div>
      ) : null}
    </div>
  );
}
