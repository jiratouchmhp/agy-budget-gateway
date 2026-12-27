import { useState, type ReactNode } from 'react';
import { computeCostBreakdown, describeSecurityFinding, describeTestCost, type EnforcementScope, type ModelCatalogEntry } from '@agy/shared';
import { MessageSquareText, RefreshCw } from 'lucide-react';
import { Link } from '../../../router';
import { useSession } from '../../../session';
import { formatDisplayCurrency, formatLatency, formatTokens, pluralize } from '../../../utils/format';
import { BudgetDecisionTag, ModelArmorVerdictTag, StatusTag } from '../../StatusTag';
import type { TopUpDrawerTarget } from '../../TopUpDrawer';
import { colorFor } from '../../ui/colors';
import { Legend, SplitBar } from '../../ui/Bars';
import { Card } from '../../ui/Card';
import { CountUp } from '../../ui/CountUp';
import { EmptyArt } from '../../ui/EmptyArt';
import { linkClass } from '../../ui/Page';
import { modelDisplayName, type ModelTestState, type TestOutcome, type TestPerson } from './useModelTest';

const usd = (n: number) => formatDisplayCurrency(n, { decimals: n === 0 ? 0 : 4 });
export const wasStopped = (o: TestOutcome) => o.budgetAction === 'BLOCK' || o.httpStatus === 429;

/** What each kind of token cost. Null when the parts do not add up to what was charged. */
function costParts(o: TestOutcome, models: readonly ModelCatalogEntry[]) {
  const pricingEntry = models.find((m) => m.modelId === o.servedModel);
  if (!pricingEntry || o.usage.estimatedUsd <= 0) return null;
  const c = computeCostBreakdown({
    modelId: o.servedModel,
    inputTokens: o.usage.inputTokens,
    cachedTokens: o.usage.cachedInputTokens,
    outputTokens: o.usage.outputTokens,
    thinkingTokens: o.usage.thinkingTokens,
    pricingEntry,
  });
  if (Math.abs(c.costUsd - o.usage.estimatedUsd) > Math.max(0.000002, o.usage.estimatedUsd * 0.005)) return null;
  return [
    { id: 'input', label: 'Input', value: c.inputCostUsd },
    { id: 'cached', label: 'Cached', value: c.cachedInputCostUsd },
    { id: 'output', label: 'Output', value: c.outputCostUsd },
    { id: 'thinking', label: 'Reasoning', value: c.thinkingCostUsd },
  ]
    .filter((p) => p.value > 0)
    .map((p) => ({ ...p, color: colorFor('kind', p.id), display: usd(p.value) }));
}

function Figure({ label, value, children }: { label: string; value: ReactNode; children?: ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-small text-muted">{label}</p>
      <div className="mt-0.5 font-mono-tabular text-title font-semibold text-secondary-ink">{value}</div>
      {children}
    </div>
  );
}

/** The answer, what it cost, and how fast it was. */
export function ResultCard({
  test,
  person,
  onTrace,
  onGrant,
}: {
  test: ModelTestState;
  person: TestPerson;
  onTrace: (outcome: TestOutcome) => void;
  onGrant: (target: TopUpDrawerTarget) => void;
}) {
  const { can, role } = useSession();
  const isAuditor = role === 'security_auditor';
  const { outcome, answer, running, isLiveGateway, models } = test;
  const [showHeaders, setShowHeaders] = useState(false);
  const headers = Object.entries(test.headers).filter(([k]) => {
    const name = k.toLowerCase();
    return name.startsWith('x-agy') || name === 'content-type' || name === 'retry-after';
  });

  if (!outcome && !answer && !running) {
    return (
      <Card span={7} wide icon={MessageSquareText} title="Model response" testId="model-test-result-card">
        <div data-testid="sim-stream-output" className="grid flex-1 place-content-center">
          <EmptyArt scene="chart" title="No test yet" />
        </div>
      </Card>
    );
  }

  const stopped = outcome ? wasStopped(outcome) : false;
  const parts = outcome ? costParts(outcome, models) : null;
  const written = outcome ? outcome.usage.outputTokens + outcome.usage.thinkingTokens : 0;
  const perSecond = outcome && outcome.latencyMs > 0 && written > 0 && isLiveGateway ? Math.round((1000 * written) / outcome.latencyMs) : null;
  const budgetOf: Record<EnforcementScope, string> = {
    user_daily: `${person.user.displayName}, today`,
    user_monthly: `${person.user.displayName}, this month`,
    team_monthly: person.team.name,
    bu_monthly: person.bu.name,
    org_monthly: person.org.name,
  };
  const charged = budgetOf[outcome?.triggeredScope ?? 'user_monthly'];
  const banner = !outcome
    ? undefined
    : stopped
      ? 'sim-block-banner'
      : outcome.wasDowngraded
        ? 'sim-downgrade-banner'
        : outcome.httpStatus >= 400
          ? 'sim-error-banner'
          : 'sim-allow-banner';

  function grant() {
    if (!outcome) return;
    const scope = outcome.triggeredScope;
    onGrant(
      scope === 'team_monthly'
        ? { mode: 'emergency', scopeType: 'team', scopeId: person.team.teamId, scopeName: person.team.name }
        : scope === 'bu_monthly'
          ? { mode: 'emergency', scopeType: 'bu', scopeId: person.bu.buId, scopeName: person.bu.name }
          : { mode: 'emergency', scopeType: 'user', scopeId: person.user.userId, scopeName: person.user.displayName },
    );
  }

  return (
    <Card
      span={7}
      wide
      icon={MessageSquareText}
      title={
        !outcome
          ? 'Model response'
          : outcome.wasDowngraded
            ? `${modelDisplayName(models, outcome.requestedModel)} → ${modelDisplayName(models, outcome.servedModel)} (downgraded)`
            : modelDisplayName(models, outcome.servedModel)
      }
      finding={parts ? describeTestCost(parts.map((p) => ({ label: p.label, usd: p.value }))) : null}
      action={
        outcome ? (
          <span className="flex items-center gap-3">
            <BudgetDecisionTag decision={outcome.budgetAction} httpStatus={outcome.httpStatus} />
            {outcome.traceId ? (
              <button type="button" id="sim-inspect-trace-btn" data-testid="sim-inspect-trace-btn" onClick={() => onTrace(outcome)} className={linkClass}>
                Inspect trace
              </button>
            ) : null}
          </span>
        ) : null
      }
      testId="model-test-result-card"
    >
      <div data-testid={banner} className="flex flex-1 flex-col">
        <div
          data-testid="sim-stream-output"
          aria-live="polite"
          className="max-h-[320px] min-h-[120px] flex-1 overflow-y-auto rounded-xl border border-line bg-paper p-4 text-body leading-relaxed whitespace-pre-wrap text-ink"
        >
          {answer ? (
            answer
          ) : outcome && stopped ? (
            <>
              <span className="font-semibold text-bad">Blocked: {charged} budget cap reached.</span>
              {outcome.errorMessage ? <span className="mt-2 block text-small text-muted">{outcome.errorMessage}</span> : null}
            </>
          ) : outcome?.errorMessage ? (
            <span className="text-bad">{outcome.errorMessage}</span>
          ) : running ? (
            <span className="inline-flex items-center gap-2 text-mid">
              <RefreshCw className="size-4 animate-spin text-plot" aria-hidden="true" />
              Waiting for response…
            </span>
          ) : (
            <span className="text-muted">Empty response.</span>
          )}
        </div>
        {outcome?.errorMessage && answer ? <p className="mt-2 text-small text-bad">{outcome.errorMessage}</p> : null}

        {outcome ? (
          <div key={outcome.requestId} className="anim-fade mt-4 grid gap-x-6 gap-y-4 sm:grid-cols-[1.7fr_1fr_1fr]">
            <Figure label="Cost" value={<CountUp value={outcome.usage.estimatedUsd} format={usd} />}>
              {parts && parts.length > 0 ? (
                <>
                  <SplitBar parts={parts} className="mt-2" label="Cost of the test" />
                  <Legend className="mt-2" items={parts} />
                </>
              ) : null}
            </Figure>
            <Figure label="Latency" value={formatLatency(outcome.latencyMs)}>
              <p className="mt-1 text-small text-mid">
                {perSecond ? `${perSecond.toLocaleString('en-US')} tokens/sec` : `${formatTokens(written)} output tokens`}
              </p>
            </Figure>
            <div className="min-w-0">
              <p className="text-small text-muted">Prompt protection</p>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <ModelArmorVerdictTag verdict={outcome.modelArmorVerdict} />
                {outcome.detectedFindings.map((f) => (
                  <StatusTag key={f} label={describeSecurityFinding(f).shortLabel} tone="alert" />
                ))}
              </div>
              <p className="mt-2 text-small text-mid">
                {formatTokens(outcome.usage.inputTokens)} input tokens
                {outcome.usage.cachedInputTokens > 0 ? `, ${formatTokens(outcome.usage.cachedInputTokens)} cached` : ''}
              </p>
            </div>
          </div>
        ) : null}

        {outcome?.modelArmorVerdict === 'MASKED' && outcome.redactedPrompt ? (
          <div className="mt-4 rounded-xl bg-warn-soft px-3.5 py-3 text-small">
            <p className="font-semibold text-warn">Masked prompt sent to model</p>
            <p className="mt-1 font-code text-caption break-words text-ink">{outcome.redactedPrompt}</p>
          </div>
        ) : null}

        {outcome ? (
          <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line pt-3 text-small">
            <span className="text-muted">
              {stopped ? 'Blocked by' : 'Charged to'} <span className="font-medium text-ink">{charged}</span>
            </span>
            {stopped ? (
              <>
                {can.canIssueEmergencyTopUp && !isAuditor ? (
                  <button type="button" id="sim-emergency-topup-btn" data-testid="sim-emergency-topup-btn" onClick={grant} className="ledger-btn-secondary">
                    Grant budget top-up
                  </button>
                ) : null}
                {!isAuditor ? (
                  <Link to={{ page: 'budgets', view: 'requests' }} data-testid="sim-jump-topups-btn" className={linkClass}>
                    Open top-up requests
                  </Link>
                ) : null}
              </>
            ) : null}
            {can.canViewSocPromptAudit && (outcome.modelArmorVerdict === 'MASKED' || outcome.modelArmorVerdict === 'BLOCKED') ? (
              <Link to={{ page: 'audit', view: 'security' }} className={linkClass}>
                View in Security findings
              </Link>
            ) : null}
            {headers.length > 0 ? (
              <button type="button" id="sim-toggle-headers" aria-expanded={showHeaders} onClick={() => setShowHeaders((v) => !v)} className={`ml-auto ${linkClass}`}>
                {showHeaders ? 'Hide headers' : `Show ${pluralize(headers.length, 'header')}`}
              </button>
            ) : null}
          </div>
        ) : null}
        {showHeaders && headers.length > 0 ? (
          <dl className="anim-fade mt-3 grid grid-cols-1 gap-x-4 gap-y-1 rounded-xl border border-line bg-paper p-3 font-code text-caption sm:grid-cols-2">
            {headers.map(([k, v]) => (
              <div key={k} className="min-w-0 break-all">
                <dt className="inline font-semibold text-mid">{k}: </dt>
                <dd className="inline text-ink">{v}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>
    </Card>
  );
}
