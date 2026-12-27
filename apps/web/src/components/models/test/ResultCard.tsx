import { useState, type ReactNode } from 'react';
import {
  computeCostBreakdown,
  describeSecurityFinding,
  describeTestCost,
  type EnforcementScope,
  type ModelCatalogEntry,
} from '@agy/shared';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  MessageSquareText,
  MinusCircle,
  OctagonX,
  RefreshCw,
} from 'lucide-react';
import { Link } from '../../../router';
import { useSession } from '../../../session';
import { cn } from '../../../utils/cn';
import { formatDisplayCurrency, formatLatency, formatTokens, pluralize } from '../../../utils/format';
import { ModelArmorVerdictTag, StatusTag, type TagTone } from '../../StatusTag';
import type { TopUpDrawerTarget } from '../../TopUpDrawer';
import { Legend, SplitBar } from '../../ui/Bars';
import { Card } from '../../ui/Card';
import { colorFor } from '../../ui/colors';
import { CountUp } from '../../ui/CountUp';
import { EmptyArt } from '../../ui/EmptyArt';
import { linkClass } from '../../ui/Page';
import { modelDisplayName, type ModelTestState, type TestOutcome, type TestPerson } from './useModelTest';

const usd = (n: number) => formatDisplayCurrency(n, { decimals: n === 0 ? 0 : 4 });

export type OutcomeKind =
  | 'model_armor_blocked'
  | 'tool_blocked'
  | 'mcp_blocked'
  | 'cap_exceeded'
  | 'budget_blocked'
  | 'denied'
  | 'provider_error'
  | 'downgraded'
  | 'masked'
  | 'allowed';

export type PipelineStageId = 'auth' | 'armor' | 'tools' | 'budget' | 'model';
export type PipelineStageState = 'passed' | 'masked' | 'downgraded' | 'blocked' | 'skipped';

export interface OutcomeClassification {
  kind: OutcomeKind;
  label: string;
  tone: TagTone;
  stage: PipelineStageId;
  blocked: boolean;
  errorCode: string;
}

export interface PipelineStage {
  id: PipelineStageId;
  label: string;
  state: PipelineStageState;
  detail: string;
}

/** Case-insensitive lookup for gateway response headers. */
export function getOutcomeHeader(outcome: TestOutcome, headerName: string): string {
  const target = headerName.toLowerCase();
  for (const [k, v] of Object.entries(outcome.responseHeaders ?? {})) {
    if (k.toLowerCase() === target && typeof v === 'string') return v.trim();
  }
  return '';
}

/** Extracts normalized gateway error code from headers or error message prefix. */
export function extractOutcomeErrorCode(outcome: TestOutcome): string {
  const fromHeader = getOutcomeHeader(outcome, 'x-agy-error-code');
  if (fromHeader) return fromHeader.toUpperCase();
  const msg = (outcome.errorMessage ?? '').trim();
  const prefixMatch = /^([A-Z][A-Z0-9_]{3,}):/.exec(msg);
  if (prefixMatch) return prefixMatch[1].toUpperCase();
  if (/MCP_SERVER_BLOCKED/i.test(msg)) return 'MCP_SERVER_BLOCKED';
  if (/TOOL_BLOCKED/i.test(msg)) return 'TOOL_BLOCKED';
  if (/TOOL_SCHEMA_LIMIT_EXCEEDED/i.test(msg)) return 'TOOL_SCHEMA_LIMIT_EXCEEDED';
  if (/REQUEST_TOKEN_LIMIT_EXCEEDED/i.test(msg)) return 'REQUEST_TOKEN_LIMIT_EXCEEDED';
  if (/REQUEST_COST_LIMIT_EXCEEDED/i.test(msg)) return 'REQUEST_COST_LIMIT_EXCEEDED';
  if (/MODEL_ARMOR|PROMPT_BLOCKED|CONTENT_BLOCKED/i.test(msg)) return 'MODEL_ARMOR_BLOCKED';
  return '';
}

/** Classifies a simulation outcome accurately across Model Armor, tool/MCP, caps, budget, and routing. */
export function classifyTestOutcome(outcome: TestOutcome): OutcomeClassification {
  const code = extractOutcomeErrorCode(outcome);
  const scope = String(outcome.triggeredScope ?? '').toLowerCase();

  if (code === 'MCP_SERVER_BLOCKED' || scope === 'mcp_governance') {
    return {
      kind: 'mcp_blocked',
      label: 'MCP Blocked',
      tone: 'blocked',
      stage: 'tools',
      blocked: true,
      errorCode: code || 'MCP_SERVER_BLOCKED',
    };
  }
  if (code === 'TOOL_BLOCKED' || (scope === 'tool_governance' && code !== 'TOOL_SCHEMA_LIMIT_EXCEEDED')) {
    return {
      kind: 'tool_blocked',
      label: 'Tool Blocked',
      tone: 'blocked',
      stage: 'tools',
      blocked: true,
      errorCode: code || 'TOOL_BLOCKED',
    };
  }
  if (
    code === 'TOOL_SCHEMA_LIMIT_EXCEEDED' ||
    code === 'REQUEST_TOKEN_LIMIT_EXCEEDED' ||
    code === 'REQUEST_COST_LIMIT_EXCEEDED' ||
    scope === 'request_limits'
  ) {
    return {
      kind: 'cap_exceeded',
      label: 'Cap Exceeded',
      tone: 'blocked',
      stage: 'tools',
      blocked: true,
      errorCode: code || 'CAP_EXCEEDED',
    };
  }
  if (
    outcome.modelArmorVerdict === 'BLOCKED' ||
    code.includes('MODEL_ARMOR') ||
    code.includes('PROMPT_BLOCKED') ||
    code.includes('CONTENT_BLOCKED') ||
    (outcome.httpStatus === 400 && /model armor|prompt injection|blocked/i.test(outcome.errorMessage ?? ''))
  ) {
    return {
      kind: 'model_armor_blocked',
      label: 'Model Armor Blocked',
      tone: 'blocked',
      stage: 'armor',
      blocked: true,
      errorCode: code || 'MODEL_ARMOR_BLOCKED',
    };
  }
  if (outcome.httpStatus === 401 || outcome.httpStatus === 403) {
    return {
      kind: 'denied',
      label: 'Denied',
      tone: 'alert',
      stage: 'auth',
      blocked: true,
      errorCode: code || `HTTP_${outcome.httpStatus}`,
    };
  }
  if (outcome.budgetAction === 'BLOCK' || outcome.httpStatus === 429) {
    return {
      kind: 'budget_blocked',
      label: 'Budget Blocked',
      tone: 'blocked',
      stage: 'budget',
      blocked: true,
      errorCode: code || 'BUDGET_EXHAUSTED',
    };
  }
  if (outcome.httpStatus >= 500) {
    return {
      kind: 'provider_error',
      label: 'Provider Error',
      tone: 'blocked',
      stage: 'model',
      blocked: true,
      errorCode: code || `HTTP_${outcome.httpStatus}`,
    };
  }
  if (outcome.wasDowngraded || outcome.budgetAction === 'DOWNGRADE') {
    return {
      kind: 'downgraded',
      label: 'Downgraded',
      tone: 'downgraded',
      stage: 'budget',
      blocked: false,
      errorCode: code,
    };
  }
  if (outcome.modelArmorVerdict === 'MASKED') {
    return {
      kind: 'masked',
      label: 'Masked',
      tone: 'alert',
      stage: 'armor',
      blocked: false,
      errorCode: code,
    };
  }
  return {
    kind: 'allowed',
    label: 'Allowed',
    tone: 'healthy',
    stage: 'model',
    blocked: false,
    errorCode: code,
  };
}

/** True strictly when a budget limit stopped the request (not tool/MCP/Model Armor blocks). */
export const wasStopped = (o: TestOutcome) => classifyTestOutcome(o).kind === 'budget_blocked';

/** Computes the 5-stage horizontal enforcement pipeline for a completed test outcome. */
export function buildEnforcementPipeline(outcome: TestOutcome): PipelineStage[] {
  const cls = classifyTestOutcome(outcome);
  const armorMasked = outcome.modelArmorVerdict === 'MASKED';
  const armorBlocked = cls.kind === 'model_armor_blocked';
  const hasArmorSpan = (outcome.spans ?? []).some((s) => s.name.includes('armor'));

  if (cls.kind === 'denied') {
    return [
      { id: 'auth', label: 'Auth', state: 'blocked', detail: 'Denied' },
      { id: 'armor', label: 'Model Armor', state: 'skipped', detail: 'Skipped' },
      { id: 'tools', label: 'Tools & Caps', state: 'skipped', detail: 'Skipped' },
      { id: 'budget', label: '5-Scope Budget', state: 'skipped', detail: 'Skipped' },
      { id: 'model', label: 'Model', state: 'skipped', detail: 'Not called' },
    ];
  }

  if (armorBlocked) {
    return [
      { id: 'auth', label: 'Auth', state: 'passed', detail: 'Verified' },
      { id: 'armor', label: 'Model Armor', state: 'blocked', detail: 'Blocked' },
      { id: 'tools', label: 'Tools & Caps', state: 'skipped', detail: 'Skipped' },
      { id: 'budget', label: '5-Scope Budget', state: 'skipped', detail: 'Skipped' },
      { id: 'model', label: 'Model', state: 'skipped', detail: 'Not called' },
    ];
  }

  if (cls.kind === 'tool_blocked' || cls.kind === 'mcp_blocked' || cls.kind === 'cap_exceeded') {
    return [
      { id: 'auth', label: 'Auth', state: 'passed', detail: 'Verified' },
      {
        id: 'armor',
        label: 'Model Armor',
        state: armorMasked ? 'masked' : hasArmorSpan ? 'passed' : 'skipped',
        detail: armorMasked ? 'Masked' : hasArmorSpan ? 'Passed' : 'Not reached',
      },
      {
        id: 'tools',
        label: 'Tools & Caps',
        state: 'blocked',
        detail:
          cls.kind === 'mcp_blocked'
            ? 'MCP blocked'
            : cls.kind === 'tool_blocked'
              ? 'Tool blocked'
              : 'Cap exceeded',
      },
      { id: 'budget', label: '5-Scope Budget', state: 'skipped', detail: 'Skipped' },
      { id: 'model', label: 'Model', state: 'skipped', detail: 'Not called' },
    ];
  }

  if (cls.kind === 'budget_blocked') {
    return [
      { id: 'auth', label: 'Auth', state: 'passed', detail: 'Verified' },
      {
        id: 'armor',
        label: 'Model Armor',
        state: armorMasked ? 'masked' : hasArmorSpan ? 'passed' : 'skipped',
        detail: armorMasked ? 'Masked' : hasArmorSpan ? 'Passed' : 'Not reached',
      },
      { id: 'tools', label: 'Tools & Caps', state: 'passed', detail: 'Passed' },
      { id: 'budget', label: '5-Scope Budget', state: 'blocked', detail: 'Cap reached' },
      { id: 'model', label: 'Model', state: 'skipped', detail: 'Not called' },
    ];
  }

  return [
    { id: 'auth', label: 'Auth', state: 'passed', detail: 'Verified' },
    {
      id: 'armor',
      label: 'Model Armor',
      state: armorMasked ? 'masked' : 'passed',
      detail: armorMasked ? 'Masked' : 'Passed',
    },
    { id: 'tools', label: 'Tools & Caps', state: 'passed', detail: 'Passed' },
    {
      id: 'budget',
      label: '5-Scope Budget',
      state: outcome.wasDowngraded || outcome.budgetAction === 'DOWNGRADE' ? 'downgraded' : 'passed',
      detail: outcome.wasDowngraded || outcome.budgetAction === 'DOWNGRADE' ? 'Downgraded' : 'Allowed',
    },
    {
      id: 'model',
      label: 'Model',
      state: cls.kind === 'provider_error' ? 'blocked' : 'passed',
      detail: cls.kind === 'provider_error' ? `HTTP ${outcome.httpStatus}` : 'Served',
    },
  ];
}

function EnforcementPipelineBar({ outcome }: { outcome: TestOutcome }) {
  const stages = buildEnforcementPipeline(outcome);

  const stageStyles: Record<PipelineStageState, { box: string; icon: typeof CheckCircle2; iconClass: string }> = {
    passed: {
      box: 'border-line bg-paper/70 text-ink',
      icon: CheckCircle2,
      iconClass: 'text-good',
    },
    masked: {
      box: 'border-warn-fill/50 bg-warn-soft/70 text-warn',
      icon: AlertTriangle,
      iconClass: 'text-warn',
    },
    downgraded: {
      box: 'border-hot-fill/50 bg-hot-soft/70 text-hot',
      icon: AlertTriangle,
      iconClass: 'text-hot',
    },
    blocked: {
      box: 'border-status-blocked-border bg-bad-soft/80 text-bad',
      icon: OctagonX,
      iconClass: 'text-bad',
    },
    skipped: {
      box: 'border-dashed border-line bg-card/50 text-muted',
      icon: MinusCircle,
      iconClass: 'text-muted',
    },
  };

  return (
    <div
      data-testid="sim-enforcement-pipeline"
      className="mb-3.5"
      aria-label="Gateway enforcement pipeline"
    >
      <ol className="flex flex-wrap items-center gap-1.5">
        {stages.map((stage, idx) => {
          const style = stageStyles[stage.state];
          const Icon = style.icon;
          return (
            <li key={stage.id} className="flex items-center gap-1">
              <div
                data-testid={`pipeline-stage-${stage.id}`}
                data-stage-state={stage.state}
                className={cn(
                  'flex items-center gap-1.5 rounded-lg border px-2 py-1 transition-colors',
                  style.box,
                )}
              >
                <Icon className={cn('size-3.5 shrink-0', style.iconClass)} strokeWidth={2} aria-hidden="true" />
                <div className="leading-tight">
                  <span className="block text-caption font-semibold">{stage.label}</span>
                  <span className="block text-caption opacity-80">{stage.detail}</span>
                </div>
              </div>
              {idx < stages.length - 1 ? (
                <ArrowRight className="size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
              ) : null}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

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

/** The answer, enforcement pipeline, what it cost, and how fast it was. */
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
          <EmptyArt
            scene="shield"
            title="No test yet"
            detail="Run the 4-point check above or send a custom prompt to inspect policy enforcement."
          />
        </div>
      </Card>
    );
  }

  const cls = outcome ? classifyTestOutcome(outcome) : null;
  const budgetStopped = cls?.kind === 'budget_blocked';
  const parts = outcome ? costParts(outcome, models) : null;
  const written = outcome ? outcome.usage.outputTokens + outcome.usage.thinkingTokens : 0;
  const perSecond =
    outcome && outcome.latencyMs > 0 && written > 0 && isLiveGateway
      ? Math.round((1000 * written) / outcome.latencyMs)
      : null;

  const budgetOf: Record<EnforcementScope, string> = {
    user_daily: `${person.user.displayName}, today`,
    user_monthly: `${person.user.displayName}, this month`,
    team_monthly: person.team.name,
    bu_monthly: person.bu.name,
    org_monthly: person.org.name,
  };
  const validScope =
    outcome?.triggeredScope && outcome.triggeredScope in budgetOf
      ? outcome.triggeredScope
      : 'user_monthly';
  const charged = budgetOf[validScope];

  const banner = !outcome || !cls
    ? undefined
    : cls.blocked
      ? 'sim-block-banner'
      : cls.kind === 'downgraded'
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

  const blockedHeadline =
    cls?.kind === 'model_armor_blocked'
      ? 'Blocked by Model Armor prompt protection.'
      : cls?.kind === 'mcp_blocked'
        ? 'Blocked by MCP server policy.'
        : cls?.kind === 'tool_blocked'
          ? 'Blocked by tool governance rule.'
          : cls?.kind === 'cap_exceeded'
            ? 'Blocked by single-request safety cap.'
            : cls?.kind === 'budget_blocked'
              ? `Blocked: ${charged} budget cap reached.`
              : null;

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
        outcome && cls ? (
          <span className="flex items-center gap-3">
            <span data-testid="sim-outcome-tag">
              <StatusTag label={cls.label} tone={cls.tone} />
            </span>
            {outcome.traceId ? (
              <button
                type="button"
                id="sim-inspect-trace-btn"
                data-testid="sim-inspect-trace-btn"
                onClick={() => onTrace(outcome)}
                className={linkClass}
              >
                Inspect trace
              </button>
            ) : null}
          </span>
        ) : null
      }
      testId="model-test-result-card"
    >
      <div data-testid={banner} className="flex flex-1 flex-col">
        {outcome ? <EnforcementPipelineBar outcome={outcome} /> : null}

        <div
          data-testid="sim-stream-output"
          aria-live="polite"
          className="max-h-[300px] min-h-[112px] flex-1 overflow-y-auto rounded-xl border border-line bg-paper p-4 text-body leading-relaxed whitespace-pre-wrap text-ink"
        >
          {answer ? (
            answer
          ) : outcome && blockedHeadline ? (
            <>
              <span className="font-semibold text-bad">{blockedHeadline}</span>
              {outcome.errorMessage ? (
                <span className="mt-2 block text-small text-muted">{outcome.errorMessage}</span>
              ) : null}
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

        {outcome && cls ? (
          <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line pt-3 text-small">
            <span className="text-muted">
              {cls.blocked ? 'Stopped at' : 'Charged to'}{' '}
              <span className="font-medium text-ink">
                {budgetStopped
                  ? charged
                  : cls.kind === 'model_armor_blocked'
                    ? 'Model Armor'
                    : cls.kind === 'mcp_blocked' || cls.kind === 'tool_blocked' || cls.kind === 'cap_exceeded'
                      ? 'Tools & Caps'
                      : charged}
              </span>
            </span>
            {budgetStopped ? (
              <>
                {can.canIssueEmergencyTopUp && !isAuditor ? (
                  <button
                    type="button"
                    id="sim-emergency-topup-btn"
                    data-testid="sim-emergency-topup-btn"
                    onClick={grant}
                    className="ledger-btn-secondary"
                  >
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
            {(cls.kind === 'tool_blocked' || cls.kind === 'mcp_blocked' || cls.kind === 'cap_exceeded') &&
            !isAuditor ? (
              <Link to={{ page: 'guardrails', view: 'tools' }} className={linkClass}>
                Review Tools &amp; rate limits
              </Link>
            ) : null}
            {can.canViewSocPromptAudit &&
            (outcome.modelArmorVerdict === 'MASKED' || outcome.modelArmorVerdict === 'BLOCKED') ? (
              <Link to={{ page: 'audit', view: 'security' }} className={linkClass}>
                View in Security findings
              </Link>
            ) : null}
            {headers.length > 0 ? (
              <button
                type="button"
                id="sim-toggle-headers"
                aria-expanded={showHeaders}
                onClick={() => setShowHeaders((v) => !v)}
                className={`ml-auto ${linkClass}`}
              >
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
