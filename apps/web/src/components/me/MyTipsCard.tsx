import { Brain, DatabaseZap, FileStack, Lightbulb, Scale, Wrench, type LucideIcon } from 'lucide-react';
import type { DeveloperCoachingSummary } from '@agy/shared';
import { fill, type PortalCopy } from '../../i18n/portalCopy';
import { BarList } from '../ui/Bars';
import { Card } from '../ui/Card';
import { IconTile } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { formatCount } from '../viz';
import type { MyFormat } from './format';

type Tip = DeveloperCoachingSummary['tips'][number];

const ICONS: Record<string, LucideIcon> = {
  'tip-cache-below-team': DatabaseZap,
  'tip-cache-low': DatabaseZap,
  'tip-thinking-high': Brain,
  'tip-long-context': FileStack,
  'tip-frontier-heavy': Scale,
};

/** The server writes tips in English. The known ones are written again here from the same numbers. */
function tipText(tip: Tip, c: DeveloperCoachingSummary, tp: PortalCopy['portal']): { title: string; detail: string } {
  const top = c.topModels[0];
  const personal = c.personalCacheHitRatePct.toFixed(0);
  switch (tip.id) {
    case 'tip-cache-below-team':
      return {
        title: fill(tp.tipCacheBelowTeamTitle, { personal, team: (c.teamAvgCacheHitPct ?? 0).toFixed(0) }),
        detail: tp.tipCacheBelowTeamDetail,
      };
    case 'tip-cache-low':
      return { title: fill(tp.tipCacheLowTitle, { personal }), detail: tp.tipCacheLowDetail };
    case 'tip-thinking-high':
      return { title: fill(tp.tipThinkingHighTitle, { pct: c.thinkingCostSharePct.toFixed(0) }), detail: tp.tipThinkingHighDetail };
    case 'tip-long-context':
      return {
        title: fill(tp.tipLongContextTitle, {
          count: c.longContextRequests,
          label: c.longContextRequests === 1 ? tp.dayTooltipRequest : tp.dayTooltipRequests,
        }),
        detail: tp.tipLongContextDetail,
      };
    case 'tip-frontier-heavy':
      if (!top) break;
      return {
        title: fill(tp.tipFrontierHeavyTitle, { model: top.displayName, spendPct: top.spendSharePct.toFixed(0) }),
        detail: fill(tp.tipFrontierHeavyDetail, { model: top.displayName, reqPct: top.requestSharePct.toFixed(0) }),
      };
  }
  return { title: tip.title, detail: tip.detail };
}

/** What to change to get more out of the budget, and the tools used most. */
export function MyTipsCard({ coaching, copy, format }: { coaching: DeveloperCoachingSummary | undefined; copy: PortalCopy; format: MyFormat }) {
  const tp = copy.portal;
  const tips = (coaching?.tips ?? []).slice(0, 2);
  const tools = (coaching?.topTools ?? []).filter((t) => t.invocations > 0).slice(0, tips.length > 0 ? 3 : 5);
  const toolBars = (
    <BarList
      label={tp.topToolsLabel}
      items={tools.map((t) => ({
        id: `${t.mcpServer ?? ''}:${t.toolName}`,
        label: t.toolName,
        value: t.invocations,
        display: formatCount(t.invocations),
        right: t.errorRatePct > 0 ? fill(tp.toolsFailed, { pct: format.percent(t.errorRatePct) }) : undefined,
      }))}
    />
  );
  if (tips.length === 0 && tools.length > 0) {
    return (
      <Card span={6} wide icon={Wrench} title={tp.topToolsLabel} info={tp.toolsInfo} testId="portal-cost-coaching">
        {toolBars}
      </Card>
    );
  }
  return (
    <Card span={6} wide icon={Lightbulb} title={tp.tipsHeading} testId="portal-cost-coaching">
      {tips.length > 0 && coaching ? (
        <>
          <ul className="divide-y divide-line">
            {tips.map((tip) => {
              const { title, detail } = tipText(tip, coaching, tp);
              return (
                <li key={tip.id} className="flex gap-3 py-3.5 first:pt-0 last:pb-0">
                  <IconTile icon={ICONS[tip.id] ?? Lightbulb} tone={tip.severity === 'warning' ? 'warn' : 'plain'} />
                  <div className="min-w-0">
                    <p className="text-body font-medium text-ink">{title}</p>
                    <p className="mt-0.5 text-small text-mid">{detail}</p>
                  </div>
                </li>
              );
            })}
          </ul>
          {tools.length > 0 ? (
            <div className="mt-4 border-t border-line pt-3.5">
              <p className="mb-3 text-small text-mid">{tp.topToolsLabel}</p>
              {toolBars}
            </div>
          ) : null}
        </>
      ) : (
        <EmptyArt size="sm" scene="done" title={tp.tipsNoneTitle} />
      )}
    </Card>
  );
}
