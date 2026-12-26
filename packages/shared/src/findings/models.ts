import type { Finding } from './format.js';

export interface PricedModel {
  modelId: string;
  displayName: string;
  usdPer1m: number;
}

const times = (n: number) => (n < 10 ? n.toFixed(1).replace(/\.0$/, '') : String(Math.round(n)));

/** Compares the highest-priced model beside the most-used model, or beside the lowest-priced model when none is used. */
export function describeCatalogPrices(
  models: readonly PricedModel[],
  kind: string,
  mostUsedId?: string | null,
): Finding {
  const priced = models.filter((m) => m.usdPer1m > 0);
  if (priced.length < 2) return null;
  const high = priced.reduce((a, b) => (b.usdPer1m > a.usdPer1m ? b : a));
  const low = priced.reduce((a, b) => (b.usdPer1m < a.usdPer1m ? b : a));
  const used = priced.find((m) => m.modelId === mostUsedId);
  const other = used && high.usdPer1m / used.usdPer1m >= 1.5 ? used : low;
  const ratio = high.usdPer1m / other.usdPer1m;
  if (ratio < 1.5) return null;
  return `**${high.displayName}** ${kind} costs **${times(ratio)}×** as much as **${other.displayName}**.`;
}

/** The model whose share of spend is furthest above its share of requests. */
export function describeCatalogSpend(
  models: readonly { displayName: string; spendPct: number; requestPct: number }[],
): Finding {
  if (models.length === 0) return null;
  if (models.length === 1) return `All recorded usage is on **${models[0].displayName}**.`;
  const top = models.reduce((a, b) => (b.spendPct - b.requestPct > a.spendPct - a.requestPct ? b : a));
  if (top.spendPct - top.requestPct < 5) return null;
  return `**${top.displayName}** accounts for **${Math.round(top.spendPct)}%** of spend from **${Math.round(top.requestPct)}%** of requests.`;
}

/** Operational status of provider credentials. */
export function describeProviderKeys(
  keys: readonly { name: string; failed: boolean; daysLeft: number | null }[],
): { tone: 'good' | 'warn' | 'bad'; title: string } | null {
  if (keys.length === 0) return null;
  const expired = keys.filter((k) => k.daysLeft !== null && k.daysLeft < 0);
  if (expired.length > 0) {
    return {
      tone: 'bad',
      title: expired.length === 1 ? `${expired[0].name} has expired` : `${expired.length} provider keys have expired`,
    };
  }
  const failed = keys.filter((k) => k.failed);
  if (failed.length > 0) {
    return {
      tone: 'bad',
      title:
        failed.length === 1
          ? `${failed[0].name} failed its last health check`
          : `${failed.length} provider keys failed health checks`,
    };
  }
  const soon = keys.filter((k) => k.daysLeft !== null && k.daysLeft <= 30).sort((a, b) => a.daysLeft! - b.daysLeft!);
  if (soon.length === 0) {
    return {
      tone: 'good',
      title: keys.length === 1 ? 'Provider key is healthy' : `All ${keys.length} provider keys are healthy`,
    };
  }
  const days = soon[0].daysLeft!;
  return {
    tone: 'warn',
    title:
      soon.length === 1
        ? `${soon[0].name} expires ${days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`}`
        : `${soon.length} provider keys expire within 30 days`,
  };
}

/** Largest cost component in a model test request. */
export function describeTestCost(parts: readonly { label: string; usd: number }[]): Finding {
  const total = parts.reduce((sum, p) => sum + p.usd, 0);
  if (total <= 0) return null;
  const top = parts.reduce((a, b) => (b.usd > a.usd ? b : a));
  const pct = Math.round((100 * top.usd) / total);
  return pct >= 50 && pct < 100 ? `**${top.label}** accounts for **${pct}%** of request cost.` : null;
}
