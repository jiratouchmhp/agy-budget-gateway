import { useState } from 'react';
import type { ChargebackReportResponse, FinOpsDigestPayload } from '@agy/shared';
import { ChevronDown, MessageSquareText, Send, Sheet } from 'lucide-react';
import { sendFinOpsDigest } from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { getTelemetryUnavailableState, type TelemetryHealthLike } from '../costs/costsUtils';
import { UsageUnavailableBanner } from '../costs/parts';
import { formatHumanDate, sanitizePlainText } from '../finops/finopsFormat';
import { Loaded } from '../finops/parts';
import type { Request } from '../finops/useRequest';
import { AntigravityLogo } from '../icons/BrandIcons';
import { useToast } from '../ToastProvider';
import { CapMeter } from '../ui/Bars';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { Table, Th } from '../ui/Table';
import {
  formatChargebackMoney,
  formatChargebackUsdSubtitle,
  type ChargebackCurrencyOverride,
} from './costCentres';

type Channel = 'all' | 'slack' | 'teams';

/** The message that goes to the finance channel, as people will read it there. */
export function SummaryMessageCard({
  request,
  report,
  maySend,
  target,
  month,
  finished,
  currencyOverride,
}: {
  request: Request<FinOpsDigestPayload>;
  report: ChargebackReportResponse;
  maySend: boolean;
  target: { scopeType: 'org' | 'bu' | 'team'; scopeId: string };
  month: string | null;
  /** The month is over, so its spend is final. */
  finished: boolean;
  currencyOverride?: ChargebackCurrencyOverride | null;
}) {
  const { can, role } = useSession();
  const { pushToast } = useToast();
  const [channel, setChannel] = useState<Channel>('all');
  const [sending, setSending] = useState(false);
  const [open, setOpen] = useState(false);
  const digest = request.data;
  const digestHealth = getTelemetryUnavailableState(digest as TelemetryHealthLike | null);
  const fmt = (usd: number) => formatChargebackMoney(usd, currencyOverride);
  const ready = Boolean(digest?.slackConfigured || digest?.teamsConfigured);
  const kept = digest ? digest.cacheSavingsUsd + digest.downgradeSavingsUsd : 0;

  async function send() {
    setSending(true);
    try {
      const res = await sendFinOpsDigest({ target: channel, ...target, range: 'mtd', month: month ?? undefined });
      pushToast({
        variant: res.ok ? 'success' : 'warning',
        title: res.ok ? 'Monthly summary sent' : 'Summary partially delivered',
        description: res.deliveries.map((d) => `${d.channel}: ${d.message}`).join(' · '),
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Summary could not be sent',
        description: err instanceof Error ? err.message : 'Check webhook settings and try again.',
      });
    } finally {
      setSending(false);
    }
  }

  const last = new Date(Date.parse(report.billingPeriodEnd) - 1).toISOString();
  return (
    <Card
      flush
      icon={MessageSquareText}
      title="Stakeholder digest"
      finding={
        digest && !digestHealth.unavailable
          ? `Spend **${fmt(digest.mtdSpendUsd)}**, saved **${fmt(kept)}**.`
          : null
      }
      info="A concise summary of spend and savings for finance or engineering channels in Slack or Teams."
      action={
        <span className="flex flex-wrap items-center gap-2">
          {!digest || digestHealth.unavailable ? null : !ready ? (
            can.canManageSettingsAndGuardrails ? (
              <Link to={{ page: 'settings', view: 'notifications' }} className="ledger-btn-secondary ledger-btn-sm">
                Configure Slack or Teams
              </Link>
            ) : role === 'bu_admin' ? (
              <span className="text-caption text-muted">
                Ask an organization admin to configure Slack or Teams webhooks.
              </span>
            ) : null
          ) : maySend ? (
            <>
              <select aria-label="Send to" value={channel} onChange={(e) => setChannel(e.target.value as Channel)} className="ledger-input !w-auto">
                <option value="all">All channels</option>
                {digest.slackConfigured ? <option value="slack">Slack only</option> : null}
                {digest.teamsConfigured ? <option value="teams">Teams only</option> : null}
              </select>
              <button type="button" data-testid="btn-send-finops-digest" disabled={sending} aria-busy={sending} onClick={() => void send()} className="ledger-btn-secondary">
                {sending ? null : <Send className="size-3.5" strokeWidth={1.75} aria-hidden="true" />}
                {sending ? 'Sending…' : 'Send digest'}
              </button>
            </>
          ) : null}
          <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="ledger-btn-secondary ledger-btn-sm">
            {open ? 'Hide preview' : 'Preview'}
            <ChevronDown className={cn('size-3.5 transition-transform', open && 'rotate-180')} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </span>
      }
      testId="finops-digest-section"
    >
      {digestHealth.unavailable ? (
        <div className="px-[18px] pb-[18px]">
          <UsageUnavailableBanner
            title={digestHealth.title}
            detail={digestHealth.detail}
            onRetry={request.reload}
            testId="chargeback-digest-unavailable"
          />
        </div>
      ) : !open ? null : (
        <div className="px-[18px] pb-[18px]">
          <Loaded request={request} what="Summary" height={170}>
            {(d) => {
              const savedTotal = d.cacheSavingsUsd + d.downgradeSavingsUsd;
              return (
                <div className="flex gap-3 rounded-xl border border-line bg-paper p-4">
                  <span className="grid size-9 shrink-0 place-items-center rounded-[10px] border border-line bg-card">
                    <AntigravityLogo size={20} />
                  </span>
                  <div className="min-w-0 flex-1 text-small text-mid [&_strong]:font-mono-tabular [&_strong]:font-semibold [&_strong]:text-ink">
                    <p className="text-body font-semibold text-secondary-ink">
                      {d.scopeName}, {formatHumanDate(report.billingPeriodStart, report.timezone)} to {formatHumanDate(last, report.timezone)}
                    </p>
                    <div className="mt-2 grid gap-x-8 gap-y-2 md:grid-cols-2">
                      <p>
                        Spend <strong>{fmt(d.mtdSpendUsd)}</strong>
                        {d.effectiveBudgetUsd ? ` of ${fmt(d.effectiveBudgetUsd)}` : ''}
                        {!finished && d.projectedEomUsd > 0 ? (
                          <>
                            , projected <strong>{fmt(d.projectedEomUsd)}</strong> at month-end
                          </>
                        ) : null}
                      </p>
                      <p>
                        Saved <strong>{fmt(savedTotal)}</strong>
                        {savedTotal > 0 ? `: ${fmt(d.cacheSavingsUsd)} from prompt caching, ${fmt(d.downgradeSavingsUsd)} from economy model downgrades` : ''}
                      </p>
                      <p>
                        <strong>{d.activeUsersCount.toLocaleString('en-US')}</strong> of {d.provisionedUsersCount.toLocaleString('en-US')} users active
                        {d.pendingTopupsCount > 0 ? `, ${d.pendingTopupsCount} budget ${d.pendingTopupsCount === 1 ? 'request' : 'requests'} pending` : ''}
                      </p>
                      {d.topRecommendation ? <p>Top recommendation: {sanitizePlainText(d.topRecommendation.title)}</p> : null}
                    </div>
                    {d.utilizationPct !== null ? <CapMeter className="mt-3 max-w-[460px]" label={d.scopeName} usedPct={d.utilizationPct} projectedPct={finished ? null : d.projectedEomPct} /> : null}
                  </div>
                </div>
              );
            }}
          </Loaded>
        </div>
      )}
    </Card>
  );
}

/** The first lines of the FOCUS export, for people who want to check the format before they download it. */
export function FocusCard({
  report,
  currencyOverride,
}: {
  report: ChargebackReportResponse;
  currencyOverride?: ChargebackCurrencyOverride | null;
}) {
  const [open, setOpen] = useState(false);
  const rows = report.focusPreview ?? [];
  const fmt = (usd: number) => formatChargebackMoney(usd, currencyOverride);
  const usdTip = (usd: number | null | undefined, decimals?: number) =>
    formatChargebackUsdSubtitle(usd, currencyOverride, decimals) ?? undefined;
  return (
    <Card
      flush
      icon={Sheet}
      tone="plain"
      title="FOCUS 1.2 export preview"
      finding={`**${report.summary.totalFocusRows.toLocaleString('en-US')}** records this month.`}
      action={
        <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="ledger-btn-secondary ledger-btn-sm">
          {open ? 'Hide preview' : 'Preview'}
          <ChevronDown className={cn('size-3.5 transition-transform', open && 'rotate-180')} strokeWidth={1.75} aria-hidden="true" />
        </button>
      }
      testId="focus-preview-section"
    >
      {!open ? null : rows.length === 0 ? (
        <EmptyArt size="sm" scene="list" title="No FOCUS 1.2 records yet" detail="Records appear once requests are logged this month." />
      ) : (
        <Table bare label="FOCUS 1.2 export preview" minWidth={780}>
          <thead>
            <tr>
              <Th>Date</Th>
              <Th>Business unit</Th>
              <Th>SKU</Th>
              <Th align="right">Million tokens</Th>
              <Th align="right">List cost</Th>
              <Th align="right">Effective cost</Th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 10).map((r, i) => (
              <tr key={`${r.ChargePeriodStart}-${r.SkuPriceId}-${i}`}>
                <td className="whitespace-nowrap text-mid">{formatHumanDate(r.ChargePeriodStart.slice(0, 10))}</td>
                <td className="text-ink">{r.SubAccountName}</td>
                <td className="font-code text-caption text-mid">{r.SkuPriceId}</td>
                <td className="text-right font-mono-tabular text-mid">{r.PricingQuantity.toFixed(4)}</td>
                <td title={usdTip(r.ListCost, 4)} className="text-right font-mono-tabular text-muted">
                  {fmt(r.ListCost)}
                </td>
                <td title={usdTip(r.EffectiveCost, 4)} className="text-right font-mono-tabular font-semibold text-ink">
                  {fmt(r.EffectiveCost)}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
