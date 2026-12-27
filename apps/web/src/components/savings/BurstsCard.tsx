import { useEffect, useState } from 'react';
import type { FinOpsEfficiencyResponse } from '@agy/shared';
import { Flame } from 'lucide-react';
import { Link } from '../../router';
import { useSession } from '../../session';
import { formatTokens, formatUsdSubtitle } from '../../utils/format';
import { formatHumanDateTime } from '../finops/finopsFormat';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { Face } from '../ui/Face';
import { linkClass } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import { formatMoney } from '../viz';

const REASONS: Record<string, string> = {
  hourly_spend: 'High spend',
  hourly_requests: 'Many requests',
  context_bloat: 'Very large prompts',
  retry_storm: 'Repeated retries',
};

/** Hours in which one person spent or sent unusually much. */
export function BurstsCard({
  efficiency,
  highlightedBurstKey = null,
  highlightSignal = 0,
}: {
  efficiency: FinOpsEfficiencyResponse;
  highlightedBurstKey?: string | null;
  highlightSignal?: number;
}) {
  const { can } = useSession();
  const [all, setAll] = useState(false);
  const [traceId, setTraceId] = useState<string | null>(null);
  const { runawayBursts: bursts, thresholds, timezone } = efficiency;

  useEffect(() => {
    if (!highlightedBurstKey) return;
    const idx = bursts.findIndex((b) => `${b.userId}-${b.hourIso}` === highlightedBurstKey);
    if (idx >= 4) setAll(true);
    const frame = window.requestAnimationFrame(() => {
      const escapedKey =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(highlightedBurstKey)
          : highlightedBurstKey.replace(/["\\]/g, '\\$&');
      const target =
        document.querySelector(`[data-burst-key="${escapedKey}"]`) ??
        document.querySelector('[data-testid="savings-burst-watch-section"]');
      target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [highlightedBurstKey, highlightSignal, bursts]);

  const shown = bursts.slice(0, all ? 12 : 4);
  const most = Math.max(0, ...bursts.map((b) => b.spendUsd));

  return (
    <Card
      flush={bursts.length > 0}
      span={bursts.length > 0 ? 12 : 6}
      wide
      icon={Flame}
      tone="hot"
      title="Hourly spend bursts"
      finding={
        bursts.length > 0
          ? `**${bursts.length >= 20 ? '20+' : bursts.length} ${bursts.length === 1 ? 'burst' : 'bursts'}** in the last 14 days (threshold: ${formatMoney(thresholds.runawayHourlyUsdThreshold)}/hr).`
          : null
      }
      info={`Users who spent ${formatMoney(thresholds.runawayHourlyUsdThreshold)} or more, or sent at least ${thresholds.runawayHourlyReqThreshold} requests, within a single hour over the last 14 days.`}
      action={
        can.canViewFinopsAndToolAudit ? (
          <Link to={{ page: 'costs', view: 'requests' }} className={linkClass}>
            Requests
          </Link>
        ) : undefined
      }
      testId="savings-burst-watch-section"
    >
      {bursts.length === 0 ? (
        <EmptyArt size="sm" scene="done" title="No hourly spend bursts" detail="No user exceeded hourly spend or request thresholds in the last 14 days." />
      ) : (
        <>
          <Table
            label="Hourly spend bursts"
            bare
            minWidth={820}
            className="[&_td]:px-2.5! [&_th]:px-2.5! [&_tr>:first-child]:pl-3.5! [&_tr>:last-child]:pr-3.5!"
          >
            <thead>
              <tr>
                <Th className="min-w-[185px]">User</Th>
                <Th>Timestamp</Th>
                <Th>Trigger</Th>
                <Th align="right">Requests</Th>
                <Th align="right">Average prompt</Th>
                <Th>Hourly spend</Th>
                <Th align="right">
                  <span className="sr-only">Actions</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {shown.map((b) => {
                const rowKey = `${b.userId}-${b.hourIso}`;
                const isHighlighted = highlightedBurstKey === rowKey;
                return (
                <tr key={rowKey} data-burst-key={rowKey} data-selected={isHighlighted ? 'true' : undefined}>
                  <td className="min-w-[185px]">
                    <span className="flex items-center gap-2.5">
                      <Face name={b.displayName} />
                      <span className="min-w-0">
                        <span title={b.displayName} className="block max-w-[180px] truncate font-medium text-ink">
                          {b.displayName}
                        </span>
                        <span title={b.teamName} className="block max-w-[180px] truncate text-caption text-muted">
                          {b.teamName}
                        </span>
                      </span>
                    </span>
                  </td>
                  <td className="whitespace-nowrap font-mono-tabular text-mid">{formatHumanDateTime(b.hourIso, timezone)}</td>
                  <td>
                    <span className="flex flex-wrap gap-1">
                      {b.triggerReasons.map((r) => (
                        <Chip key={r} tone="hot">
                          {REASONS[r] ?? r}
                        </Chip>
                      ))}
                    </span>
                  </td>
                  <td className="text-right font-mono-tabular text-mid">{b.requestCount.toLocaleString('en-US')}</td>
                  <td className="text-right whitespace-nowrap">
                    <span className="font-mono-tabular text-ink">{formatTokens(b.avgInputTokens)} tokens</span>
                    <span className="block text-caption text-muted">{b.topModel}</span>
                  </td>
                  <td>
                    <span title={formatUsdSubtitle(b.spendUsd, 2) ?? undefined} className="font-mono-tabular font-semibold text-ink">
                      {formatMoney(b.spendUsd)}
                    </span>
                    <span className="mt-1 block h-1.5 w-20 overflow-hidden rounded-full bg-well">
                      <span
                        style={{ width: `${most > 0 ? Math.max(2, (100 * b.spendUsd) / most) : 0}%`, background: 'var(--hot-fill)' }}
                        className="anim-grow-x block h-full rounded-full"
                      />
                    </span>
                  </td>
                  <td className="text-right whitespace-nowrap">
                    <span className="inline-flex items-center gap-2.5">
                      {b.sampleTraceId ? (
                        <button type="button" onClick={() => setTraceId(b.sampleTraceId)} className="ledger-btn-secondary ledger-btn-sm">
                          View trace
                        </button>
                      ) : null}
                      <Link to={{ page: 'budgets', view: 'users', params: { q: b.userEmail } }} className={linkClass}>
                        Review limit
                      </Link>
                    </span>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </Table>
          {bursts.length > 4 ? (
            <div className="border-t border-line px-[18px] py-3">
              <button type="button" onClick={() => setAll((v) => !v)} className={`${linkClass} text-small`}>
                {all ? 'Show fewer' : `Show top ${Math.min(bursts.length, 12)}`}
              </button>
            </div>
          ) : null}
        </>
      )}
      <TraceWaterfallDrawer traceId={traceId} onClose={() => setTraceId(null)} />
    </Card>
  );
}
