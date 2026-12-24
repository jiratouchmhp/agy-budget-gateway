import { useState } from 'react';
import { ArrowDownRight, ArrowRight, Check, CircleSlash, History, ShieldX, TriangleAlert, type LucideIcon } from 'lucide-react';
import { describeMyRequests, formatClientSurfaceLabel, normalizeClientSurface, type PersonalRecentRequestItem } from '@agy/shared';
import type { PortalMeResponse } from '../../api/client';
import type { PortalCopy } from '../../i18n/portalCopy';
import { formatLatency, formatTokens, formatUsdSubtitle } from '../../utils/format';
import { VendorMark } from '../ui/Face';
import { inferVendorFromModel } from '../icons/BrandIcons';
import { Legend, SplitBar } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { Table, Th } from '../ui/Table';
import { TONE_FILL, type Tone } from '../ui/tones';
import type { MyFormat } from './format';

type Result = 'answered' | 'cheaper' | 'stopped' | 'blocked' | 'failed';
type RequestItem = PersonalRecentRequestItem & {
  httpStatus?: number | null;
  errorCode?: string | null;
  modelArmorVerdict?: string | null;
};

const LOOK: Record<Result, { icon: LucideIcon; tone: Tone; color: string }> = {
  answered: { icon: Check, tone: 'good', color: 'var(--viz-1)' },
  cheaper: { icon: ArrowDownRight, tone: 'hot', color: TONE_FILL.hot },
  stopped: { icon: CircleSlash, tone: 'bad', color: TONE_FILL.bad },
  blocked: { icon: ShieldX, tone: 'bad', color: 'var(--viz-3)' },
  failed: { icon: TriangleAlert, tone: 'plain', color: TONE_FILL.plain },
};
const ORDER = Object.keys(LOOK) as Result[];
const FIRST = 6;
const MOST = 20;

function resultOf(req: RequestItem): Result {
  const error = (req.errorCode ?? '').toUpperCase();
  const action = String(req.budgetAction ?? '').toLowerCase();
  const status = req.httpStatus ?? null;
  if (
    (req.modelArmorVerdict ?? '').toUpperCase() === 'BLOCKED' ||
    status === 400 ||
    /MODEL_ARMOR|PROMPT_BLOCKED|CONTENT_BLOCKED/.test(error)
  ) {
    return 'blocked';
  }
  if ((status !== null && status >= 500) || action === 'failed' || action === 'error' || /FAILED|UPSTREAM_ERROR/.test(error)) return 'failed';
  if (action === 'blocked' || status === 429) return 'stopped';
  if (action === 'downgraded' || (req.servedModel && req.requestedModel && req.servedModel !== req.requestedModel)) return 'cheaper';
  return 'answered';
}

/** Names of the models on this page, by id. */
export function modelNames(me: PortalMeResponse): ReadonlyMap<string, string> {
  return new Map(
    [...(me.effectiveAllowedModels ?? []), ...(me.coaching?.topModels ?? [])].map((m) => [m.modelId.toLowerCase(), m.displayName]),
  );
}

function modelName(id: string, names: ReadonlyMap<string, string>): string {
  if (!id) return '—';
  return (
    names.get(id.toLowerCase()) ??
    id
      .replace(/^vertex_ai\//, '')
      .split(/[-_]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ')
  );
}

/** What happened to the latest requests: first as one bar, then one by one. */
export function RecentRequestsCard({
  requests,
  names,
  copy,
  format,
}: {
  requests: readonly RequestItem[];
  names: ReadonlyMap<string, string>;
  copy: PortalCopy;
  format: MyFormat;
}) {
  const tp = copy.portal;
  const [all, setAll] = useState(false);
  const latest = requests.slice(0, MOST).map((req) => ({ req, result: resultOf(req) }));
  const count = (r: Result) => latest.filter((x) => x.result === r).length;
  const labels: Record<Result, string> = {
    answered: tp.resultAnswered,
    cheaper: tp.resultCheaperModel,
    stopped: tp.resultStoppedAtCap,
    blocked: tp.resultBlockedArmor,
    failed: tp.resultFailed,
  };
  const parts = ORDER.map((r) => ({ id: r, label: labels[r], value: count(r), color: LOOK[r].color, display: String(count(r)) })).filter((p) => p.value > 0);

  return (
    <Card
      span={12}
      flush
      icon={History}
      title={tp.recentRequestsTitle}
      info={tp.recentRequestsSubtitle}
      testId="portal-recent-requests"
      finding={describeMyRequests(
        { total: latest.length, stopped: count('stopped'), blocked: count('blocked'), failed: count('failed'), cheaper: count('cheaper') },
        format.locale,
      )}
      action={
        latest.length > FIRST ? (
          <button type="button" data-testid="portal-requests-toggle" onClick={() => setAll((v) => !v)} className="ledger-btn-secondary ledger-btn-sm">
            {all ? tp.showFewerRequests : `${tp.showMoreRequests} (${latest.length})`}
          </button>
        ) : null
      }
    >
      {latest.length === 0 ? (
        <EmptyArt scene="list" title={tp.recentRequestsEmptyTitle} detail={tp.recentRequestsEmptyBody} />
      ) : (
        <>
          <div className="space-y-2.5 px-[18px] pb-4">
            <SplitBar parts={parts} label={tp.resultsAria} />
            <Legend items={parts} />
          </div>
          <Table bare label={tp.recentRequestsTitle} minWidth={760}>
            <thead>
              <tr>
                <Th>{tp.colTime}</Th>
                <Th>{tp.colModel}</Th>
                <Th>{tp.colResult}</Th>
                <Th align="right">{tp.colIn}</Th>
                <Th align="right">{tp.colOut}</Th>
                <Th align="right">{tp.colCached}</Th>
                <Th align="right">{tp.colCost}</Th>
                <Th align="right">{tp.colLatency}</Th>
              </tr>
            </thead>
            <tbody>
              {latest.slice(0, all ? MOST : FIRST).map(({ req, result }, i) => {
                const served = modelName(req.servedModel || req.requestedModel, names);
                const asked = modelName(req.requestedModel, names);
                const { icon, tone } = LOOK[result];
                return (
                  <tr key={`${req.traceId || req.timestamp}-${i}`} data-testid="portal-recent-request-row">
                    <td className="font-mono-tabular text-small whitespace-nowrap text-mid">{format.time(req.timestamp)}</td>
                    <td>
                      <div className="flex items-center gap-2.5">
                        <VendorMark provider={inferVendorFromModel(req.servedModel || req.requestedModel)} size={26} />
                        <div className="min-w-0">
                          <p className="flex flex-wrap items-center gap-x-1.5 text-body font-medium whitespace-nowrap text-ink">
                            {result === 'cheaper' && asked !== served ? (
                              <>
                                <s className="font-normal text-muted">{asked}</s>
                                <ArrowRight aria-hidden="true" className="size-3.5 text-muted" strokeWidth={1.75} />
                              </>
                            ) : null}
                            {served}
                          </p>
                          {req.clientSurface ? (
                            <p className="text-caption text-muted">
                              {tp.surfaces[normalizeClientSurface(req.clientSurface)] ?? formatClientSurfaceLabel(req.clientSurface)}
                            </p>
                          ) : null}
                        </div>
                      </div>
                    </td>
                    <td className="whitespace-nowrap">
                      <Chip tone={tone} icon={icon}>
                        {labels[result]}
                      </Chip>
                    </td>
                    <td className="text-right font-mono-tabular text-small text-ink">{formatTokens(req.inputTokens)}</td>
                    <td className="text-right font-mono-tabular text-small text-ink">{formatTokens(req.outputTokens)}</td>
                    <td className="text-right font-mono-tabular text-small text-mid">{formatTokens(req.cachedInputTokens)}</td>
                    <td title={formatUsdSubtitle(req.costUsd, 4) ?? undefined} className="text-right font-mono-tabular font-semibold whitespace-nowrap text-ink">
                      {format.money(req.costUsd)}
                    </td>
                    <td className="text-right font-mono-tabular text-small whitespace-nowrap text-mid">
                      {req.latencyMs > 0 ? formatLatency(req.latencyMs) : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </>
      )}
    </Card>
  );
}
