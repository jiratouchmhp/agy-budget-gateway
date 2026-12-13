import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BudgetStatus,
  BusinessUnitNode,
  HierarchyTreeResponse,
  ModelCatalogEntry,
  OrgNode,
  TeamNode,
  TraceSpan,
  UserNode,
} from '@agy/shared';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Play,
  Shield,
  ShieldAlert,
  Sparkles,
  Zap,
} from 'lucide-react';
import {
  getHierarchy,
  getModels,
  streamGatewayRequest,
  type LiveGatewayStreamOutcome,
} from '../api/client';
import { BudgetBar } from '../components/BudgetBar';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import {
  BudgetDecisionTag,
  ModelArmorVerdictTag,
  StatusTag,
} from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { TopUpDrawer, type TopUpDrawerTarget } from '../components/TopUpDrawer';
import { TraceWaterfallDrawer } from '../components/TraceWaterfallDrawer';
import {
  formatCurrency,
  formatLatency,
  formatPercent,
  formatScopeLabel,
  formatTokens,
} from '../utils/format';

interface SimulatorPageProps {
  onJumpToTopUps: () => void;
}

interface FlattenedUser {
  user: UserNode;
  team: TeamNode;
  bu: BusinessUnitNode;
  org: OrgNode;
}

interface PromptPreset {
  id: string;
  label: string;
  badge: string;
  prompt: string;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  thinkingTokens: number;
}

const PROMPT_PRESETS: PromptPreset[] = [
  {
    id: 'standard',
    label: 'Standard Refactoring',
    badge: '~18K tok',
    prompt:
      'Refactor the Cloud SQL connection pooling layer to support IAM auth token rotation without dropping inflight transactions. Return concise TypeScript diff notes.',
    inputTokens: 16_000,
    cachedTokens: 10_000,
    outputTokens: 1_800,
    thinkingTokens: 0,
  },
  {
    id: 'heavy-loop',
    label: 'Heavy Agentic Loop (~120K tokens)',
    badge: '~120K tok',
    prompt:
      'Analyze the entire 48-file payment reconciliation monorepo, trace the micro-USD rounding edge cases across Redis Lua settlement and BigQuery export views, and emit a complete test matrix.',
    inputTokens: 120_000,
    cachedTokens: 18_000,
    outputTokens: 12_000,
    thinkingTokens: 8_000,
  },
  {
    id: 'dlp-test',
    label: 'PII / Secret DLP Test',
    badge: 'Model Armor SDP',
    prompt:
      'Debug why customer onboarding failed for SSN 123-45-6789 using backup credential sk-ant-api03-TEST9876543210abcdef1234567890 and billing card 4532-1190-8834-0012.',
    inputTokens: 14_000,
    cachedTokens: 6_000,
    outputTokens: 1_200,
    thinkingTokens: 0,
  },
];

interface SessionRunItem {
  id: string;
  timestamp: string;
  userEmail: string;
  outcome: LiveGatewayStreamOutcome;
}

export function SimulatorPage({ onJumpToTopUps }: SimulatorPageProps) {
  const { pushToast } = useToast();
  const [tree, setTree] = useState<HierarchyTreeResponse | null>(null);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedUserId, setSelectedUserId] = useState('');
  const [selectedModelId, setSelectedModelId] = useState('claude-opus-5-5');
  const [prompt, setPrompt] = useState(PROMPT_PRESETS[0].prompt);
  const [inputTokens, setInputTokens] = useState(PROMPT_PRESETS[0].inputTokens);
  const [cachedTokens, setCachedTokens] = useState(PROMPT_PRESETS[0].cachedTokens);
  const [outputTokens, setOutputTokens] = useState(PROMPT_PRESETS[0].outputTokens);
  const [thinkingTokens, setThinkingTokens] = useState(PROMPT_PRESETS[0].thinkingTokens);
  const [showAdvancedTokens, setShowAdvancedTokens] = useState(false);

  const [streaming, setStreaming] = useState(false);
  const [burstStep, setBurstStep] = useState<string | null>(null);
  const [liveStreamText, setLiveStreamText] = useState('');
  const [liveHeaders, setLiveHeaders] = useState<Record<string, string>>({});
  const [lastOutcome, setLastOutcome] = useState<LiveGatewayStreamOutcome | null>(null);
  const [history, setHistory] = useState<SessionRunItem[]>([]);
  const [showHeaders, setShowHeaders] = useState(false);

  const [traceDrawer, setTraceDrawer] = useState<{ traceId: string; spans?: TraceSpan[] } | null>(
    null,
  );
  const [topUpTarget, setTopUpTarget] = useState<TopUpDrawerTarget | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const loadData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const [h, m] = await Promise.all([getHierarchy(), getModels()]);
      setTree(h);
      const enabledModels = m.filter((item) => item.enabled);
      setModels(enabledModels.length > 0 ? enabledModels : m);

      setSelectedUserId((prev) => {
        if (prev) return prev;
        // Prefer an active developer near alert/downgrade threshold for immediate evaluation clarity
        const allUsers: UserNode[] = [];
        for (const org of h.organizations) {
          for (const bu of org.businessUnits) {
            for (const team of bu.teams) {
              for (const u of team.users) allUsers.push(u);
            }
          }
        }
        const preferred =
          allUsers.find((u) => u.userStatus === 'active' && u.utilizationPct >= 75 && u.utilizationPct < 100) ??
          allUsers.find((u) => u.userStatus === 'active') ??
          allUsers[0];
        return preferred?.userId ?? '';
      });

      setSelectedModelId((prev) => {
        const list = enabledModels.length > 0 ? enabledModels : m;
        if (list.some((item) => item.modelId === prev)) return prev;
        return (
          list.find((item) => item.modelId === 'claude-opus-5-5')?.modelId ??
          list[0]?.modelId ??
          'claude-opus-5-5'
        );
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to initialize simulator');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData(false);
    return () => {
      abortRef.current?.abort();
    };
  }, [loadData]);

  const flatUsers = useMemo<FlattenedUser[]>(() => {
    if (!tree) return [];
    const list: FlattenedUser[] = [];
    for (const org of tree.organizations) {
      for (const bu of org.businessUnits) {
        for (const team of bu.teams) {
          for (const user of team.users) {
            list.push({ user, team, bu, org });
          }
        }
      }
    }
    return list;
  }, [tree]);

  const currentCtx = useMemo(
    () => flatUsers.find((f) => f.user.userId === selectedUserId) ?? flatUsers[0] ?? null,
    [flatUsers, selectedUserId],
  );

  function applyPreset(preset: PromptPreset) {
    setPrompt(preset.prompt);
    setInputTokens(preset.inputTokens);
    setCachedTokens(preset.cachedTokens);
    setOutputTokens(preset.outputTokens);
    setThinkingTokens(preset.thinkingTokens);
  }

  async function executeSingleRequest(): Promise<LiveGatewayStreamOutcome | null> {
    if (!currentCtx) return null;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLiveStreamText('');
    setLiveHeaders({});

    const outcome = await streamGatewayRequest({
      userId: currentCtx.user.userId,
      modelId: selectedModelId,
      prompt: prompt.trim() || 'Hello from Antigravity simulator',
      simulatedInputTokens: inputTokens,
      simulatedCachedTokens: cachedTokens,
      simulatedOutputTokens: outputTokens,
      simulatedThinkingTokens: thinkingTokens,
      clientSurface: 'ops-simulator',
      signal: controller.signal,
      onHeaders: (hdrs) => {
        setLiveHeaders(hdrs);
      },
      onChunk: (_delta, accumulated) => {
        setLiveStreamText(accumulated);
      },
    });

    setLastOutcome(outcome);
    setLiveHeaders(outcome.responseHeaders);
    setHistory((prev) => [
      {
        id: `${outcome.requestId}-${Date.now()}`,
        timestamp: new Date().toLocaleTimeString('en-US', { hour12: false }),
        userEmail: currentCtx.user.email,
        outcome,
      },
      ...prev.slice(0, 14),
    ]);

    // Refresh hierarchy immediately so all 5 live scope bars show exact persisted spend
    await loadData(true);
    return outcome;
  }

  async function handleSendLive() {
    if (!currentCtx || streaming) return;
    setStreaming(true);
    setBurstStep(null);
    try {
      const outcome = await executeSingleRequest();
      if (!outcome) return;
      if (outcome.budgetAction === 'BLOCK') {
        pushToast({
          variant: 'error',
          title: 'HTTP 429 — Hard Budget Stop Enforced',
          description: outcome.errorMessage ?? 'Ceiling reached (100%). Approve a top-up to resume.',
        });
      } else if (outcome.wasDowngraded) {
        pushToast({
          variant: 'warning',
          title: `90% Auto-Downgrade: ${outcome.requestedModel} → ${outcome.servedModel}`,
          description: `Request served transparently via Flash tier (${formatCurrency(outcome.usage.estimatedUsd, 4)}).`,
        });
      } else if (outcome.modelArmorVerdict === 'MASKED') {
        pushToast({
          variant: 'info',
          title: 'Model Armor SDP Masked Sensitive Entities',
          description: `Findings redacted before persistence: ${outcome.detectedFindings.join(', ')}`,
        });
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        pushToast({
          variant: 'error',
          title: 'Gateway stream failed',
          description: err instanceof Error ? err.message : 'Unable to reach live gateway endpoint',
        });
      }
    } finally {
      setStreaming(false);
    }
  }

  async function handleSimulateBurst() {
    if (!currentCtx || streaming) return;
    setStreaming(true);
    try {
      for (let i = 1; i <= 3; i += 1) {
        setBurstStep(`Request ${i} of 3`);
        const outcome = await executeSingleRequest();
        if (!outcome || outcome.httpStatus === 429 || outcome.httpStatus === 401) {
          break;
        }
        if (i < 3) {
          await new Promise((r) => window.setTimeout(r, 280));
        }
      }
      pushToast({
        variant: 'info',
        title: 'Burst simulation complete',
        description: 'Inspect updated 5-scope utilization bars and session history.',
      });
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        pushToast({
          variant: 'error',
          title: 'Burst request interrupted',
          description: err instanceof Error ? err.message : 'Stream error',
        });
      }
    } finally {
      setBurstStep(null);
      setStreaming(false);
    }
  }

  if (loading && !tree) return <LoadingLedger rows={6} />;
  if (error && !tree) return <ErrorBanner message={error} onRetry={() => void loadData(false)} />;
  if (!tree || !currentCtx) return null;

  const scopeBars: Array<{
    key: string;
    label: string;
    spend: number;
    limit: number | null;
    pct: number;
    status: BudgetStatus;
  }> = [
    {
      key: 'user_daily',
      label: '1. User Daily Guardrail',
      spend: currentCtx.user.dailySpendUsd,
      limit: currentCtx.user.dailyLimitUsd,
      pct: currentCtx.user.dailyUtilizationPct ?? 0,
      status:
        (currentCtx.user.dailyUtilizationPct ?? 0) >= 100
          ? 'blocked'
          : (currentCtx.user.dailyUtilizationPct ?? 0) >= 90
            ? 'downgraded'
            : (currentCtx.user.dailyUtilizationPct ?? 0) >= 70
              ? 'alert'
              : 'healthy',
    },
    {
      key: 'user_monthly',
      label: `2. User Monthly (${currentCtx.user.displayName})`,
      spend: currentCtx.user.monthlySpendUsd,
      limit: currentCtx.user.effectiveLimitUsd,
      pct: currentCtx.user.utilizationPct,
      status: currentCtx.user.status,
    },
    {
      key: 'team_monthly',
      label: `3. Team Monthly (${currentCtx.team.name})`,
      spend: currentCtx.team.monthlySpendUsd,
      limit: currentCtx.team.effectiveLimitUsd,
      pct: currentCtx.team.utilizationPct,
      status: currentCtx.team.status,
    },
    {
      key: 'bu_monthly',
      label: `4. BU Monthly (${currentCtx.bu.name})`,
      spend: currentCtx.bu.monthlySpendUsd,
      limit: currentCtx.bu.effectiveLimitUsd,
      pct: currentCtx.bu.utilizationPct,
      status: currentCtx.bu.status,
    },
    {
      key: 'org_monthly',
      label: `5. Org Monthly (${currentCtx.org.name})`,
      spend: currentCtx.org.monthlySpendUsd,
      limit: currentCtx.org.effectiveLimitUsd,
      pct: currentCtx.org.utilizationPct,
      status: currentCtx.org.status,
    },
  ];

  const selectedModel = models.find((m) => m.modelId === selectedModelId);

  return (
    <div className="grid grid-cols-1 gap-6 xl:grid-cols-12" data-testid="simulator-page">
      {/* LEFT PANEL: Request Builder + Live 5-Scope Budget Monitor */}
      <div className="space-y-5 xl:col-span-5">
        <section className="ledger-surface space-y-4 p-5">
          <div className="border-b border-border pb-3">
            <h2 className="text-[14.5px] font-semibold text-ink-primary">
              Gateway Request Parameters
            </h2>
            <p className="mt-0.5 font-mono-tabular text-[11px] text-ink-muted">
              POST /gateway/v1beta/models/{selectedModelId}:streamGenerateContent?alt=sse
            </p>
          </div>

          {/* User Selector */}
          <div>
            <label
              htmlFor="sim-user-select"
              className="mb-1.5 block text-xs font-medium text-ink-secondary"
            >
              Simulate As Engineer (Live Hierarchy)
            </label>
            <select
              id="sim-user-select"
              data-testid="sim-user-select"
              value={selectedUserId}
              onChange={(e) => setSelectedUserId(e.target.value)}
              className="ledger-input text-xs"
            >
              {tree.organizations.map((org) =>
                org.businessUnits.map((bu) =>
                  bu.teams.map((team) => (
                    <optgroup key={team.teamId} label={`${bu.name} / ${team.name}`}>
                      {team.users.map((u) => (
                        <option key={u.userId} value={u.userId}>
                          {u.displayName} ({u.utilizationPct.toFixed(1)}% ·{' '}
                          {u.userStatus !== 'active' ? u.userStatus.toUpperCase() : u.status})
                        </option>
                      ))}
                    </optgroup>
                  )),
                ),
              )}
            </select>
          </div>

          {/* Model Selector */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label htmlFor="sim-model-select" className="text-xs font-medium text-ink-secondary">
                Requested Vertex AI Model Garden Endpoint
              </label>
              {selectedModel ? (
                <span className="font-mono-tabular text-[11px] text-ink-muted">
                  ${selectedModel.inputUsdPer1m}/${selectedModel.outputUsdPer1m} per 1M
                </span>
              ) : null}
            </div>
            <select
              id="sim-model-select"
              data-testid="sim-model-select"
              value={selectedModelId}
              onChange={(e) => setSelectedModelId(e.target.value)}
              className="ledger-input font-mono-tabular text-xs"
            >
              {models.map((m) => (
                <option key={m.modelId} value={m.modelId}>
                  {m.modelId} — {m.displayName} ({m.provider})
                </option>
              ))}
            </select>
            {selectedModel?.downgradeTargetModelId ? (
              <p className="mt-1 font-mono-tabular text-[11px] text-ink-muted">
                At ≥90% utilization, auto-downgrades to{' '}
                <span className="font-semibold text-status-downgraded">
                  {selectedModel.downgradeTargetModelId}
                </span>
              </p>
            ) : null}
          </div>

          {/* Prompt Presets */}
          <div>
            <span className="mb-1.5 block text-xs font-medium text-ink-secondary">
              Scenario Presets
            </span>
            <div className="flex flex-wrap gap-1.5">
              {PROMPT_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  id={`sim-preset-${preset.id}`}
                  data-testid={`sim-preset-${preset.id}`}
                  onClick={() => applyPreset(preset)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-subtle/80 px-2.5 py-1.5 text-[11.5px] font-medium text-ink-primary transition-colors hover:border-border-strong hover:bg-surface"
                >
                  <span>{preset.label}</span>
                  <span className="font-mono-tabular text-[10px] text-ink-muted">
                    {preset.badge}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {/* Prompt Textarea */}
          <div>
            <label
              htmlFor="sim-prompt-textarea"
              className="mb-1.5 block text-xs font-medium text-ink-secondary"
            >
              Prompt Payload
            </label>
            <textarea
              id="sim-prompt-textarea"
              data-testid="sim-prompt-textarea"
              rows={3}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              className="ledger-input resize-y text-xs leading-relaxed"
            />
          </div>

          {/* Token Simulation Load Override */}
          <div className="rounded-lg border border-border bg-surface-subtle/50">
            <button
              type="button"
              id="sim-toggle-tokens"
              onClick={() => setShowAdvancedTokens((v) => !v)}
              className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-ink-secondary hover:text-ink-primary"
            >
              <span>
                Simulated Token Load:{' '}
                <strong className="font-mono-tabular text-ink-primary">
                  {formatTokens(inputTokens)} in · {formatTokens(cachedTokens)} cached ·{' '}
                  {formatTokens(outputTokens)} out
                </strong>
              </span>
              {showAdvancedTokens ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
            {showAdvancedTokens ? (
              <div className="grid grid-cols-2 gap-3 border-t border-border p-3">
                <div>
                  <label className="mb-1 block text-[11px] text-ink-muted">Input Tokens</label>
                  <input
                    id="sim-input-tokens"
                    type="number"
                    min="100"
                    step="1000"
                    value={inputTokens}
                    onChange={(e) => setInputTokens(Number(e.target.value) || 0)}
                    className="ledger-input py-1 font-mono-tabular text-xs"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-ink-muted">Cached Tokens</label>
                  <input
                    id="sim-cached-tokens"
                    type="number"
                    min="0"
                    step="1000"
                    value={cachedTokens}
                    onChange={(e) => setCachedTokens(Number(e.target.value) || 0)}
                    className="ledger-input py-1 font-mono-tabular text-xs"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-ink-muted">Output Tokens</label>
                  <input
                    id="sim-output-tokens"
                    type="number"
                    min="50"
                    step="500"
                    value={outputTokens}
                    onChange={(e) => setOutputTokens(Number(e.target.value) || 0)}
                    className="ledger-input py-1 font-mono-tabular text-xs"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-ink-muted">Thinking Tokens</label>
                  <input
                    id="sim-thinking-tokens"
                    type="number"
                    min="0"
                    step="500"
                    value={thinkingTokens}
                    onChange={(e) => setThinkingTokens(Number(e.target.value) || 0)}
                    className="ledger-input py-1 font-mono-tabular text-xs"
                  />
                </div>
              </div>
            ) : null}
          </div>

          {/* Execute Actions */}
          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <button
              type="button"
              id="sim-send-btn"
              data-testid="sim-send-btn"
              disabled={streaming}
              onClick={() => void handleSendLive()}
              className="ledger-btn-primary flex-1 py-2"
            >
              <Play className="h-3.5 w-3.5" />
              {streaming && !burstStep ? 'Streaming SSE…' : 'Send Live Request'}
            </button>
            <button
              type="button"
              id="sim-burst-btn"
              data-testid="sim-burst-btn"
              disabled={streaming}
              onClick={() => void handleSimulateBurst()}
              className="ledger-btn-secondary py-2"
            >
              <Zap className="h-3.5 w-3.5 text-status-downgraded" />
              {burstStep ? burstStep : 'Simulate Burst ×3'}
            </button>
          </div>
        </section>

        {/* LIVE 5-SCOPE BUDGET MONITOR */}
        <section className="ledger-surface p-5" data-testid="sim-five-scopes">
          <div className="mb-3.5 flex items-center justify-between border-b border-border pb-3">
            <div>
              <h2 className="text-[14px] font-semibold text-ink-primary">
                Live 5-Scope Enforcement Stack
              </h2>
              <p className="text-[11.5px] text-ink-muted">
                Strictest scope governs every request (atomic micro-USD reservation)
              </p>
            </div>
            <StatusTag
              label={currentCtx.user.userStatus.toUpperCase()}
              tone={currentCtx.user.userStatus === 'active' ? 'healthy' : 'blocked'}
              mono
            />
          </div>

          <div className="space-y-3.5">
            {scopeBars.map((bar) => (
              <div key={bar.key} className="space-y-1">
                <div className="flex items-baseline justify-between gap-2 text-xs">
                  <span className="truncate font-medium text-ink-secondary">{bar.label}</span>
                  <span className="shrink-0 font-mono-tabular text-[11.5px]">
                    <strong className="text-ink-primary">{formatCurrency(bar.spend, 2)}</strong>
                    <span className="text-ink-muted">
                      {' '}
                      / {bar.limit !== null ? formatCurrency(bar.limit, 0) : '∞'}
                    </span>
                    <span className="ml-1.5 font-semibold text-ink-secondary">
                      ({formatPercent(bar.pct)})
                    </span>
                  </span>
                </div>
                <BudgetBar utilizationPct={bar.pct} status={bar.status} compact />
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* RIGHT PANEL: Live SSE Console, Enforcement Verdicts & Trace Inspection */}
      <div className="space-y-5 xl:col-span-7">
        {/* Outcome Banner */}
        {lastOutcome ? (
          lastOutcome.budgetAction === 'BLOCK' || lastOutcome.httpStatus === 429 ? (
            <section
              data-testid="sim-block-banner"
              className="ledger-surface border-status-blocked-border bg-status-blocked-bg/70 p-5"
            >
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex items-start gap-3">
                  <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-status-blocked" />
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono-tabular text-xs font-bold text-status-blocked">
                        HTTP {lastOutcome.httpStatus} TOO MANY REQUESTS
                      </span>
                      <BudgetDecisionTag decision="BLOCK" />
                      {lastOutcome.triggeredScope ? (
                        <StatusTag
                          label={`Scope: ${formatScopeLabel(lastOutcome.triggeredScope)}`}
                          tone="blocked"
                          mono
                        />
                      ) : null}
                    </div>
                    <p className="mt-1.5 text-xs leading-relaxed text-ink-primary">
                      {lastOutcome.errorMessage}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    id="sim-emergency-topup-btn"
                    data-testid="sim-emergency-topup-btn"
                    onClick={() =>
                      setTopUpTarget({
                        mode: 'emergency',
                        scopeType:
                          lastOutcome.triggeredScope === 'team_monthly'
                            ? 'team'
                            : lastOutcome.triggeredScope === 'bu_monthly'
                              ? 'bu'
                              : 'user',
                        scopeId:
                          lastOutcome.triggeredScope === 'team_monthly'
                            ? currentCtx.team.teamId
                            : lastOutcome.triggeredScope === 'bu_monthly'
                              ? currentCtx.bu.buId
                              : currentCtx.user.userId,
                        scopeName:
                          lastOutcome.triggeredScope === 'team_monthly'
                            ? currentCtx.team.name
                            : lastOutcome.triggeredScope === 'bu_monthly'
                              ? currentCtx.bu.name
                              : currentCtx.user.displayName,
                      })
                    }
                    className="ledger-btn-primary"
                  >
                    <Zap className="h-3.5 w-3.5" />
                    Emergency Top-Up
                  </button>
                  <button
                    type="button"
                    id="sim-jump-topups-btn"
                    data-testid="sim-jump-topups-btn"
                    onClick={onJumpToTopUps}
                    className="ledger-btn-secondary"
                  >
                    Jump to Top-Up Approval
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </section>
          ) : lastOutcome.wasDowngraded ? (
            <section
              data-testid="sim-downgrade-banner"
              className="ledger-surface border-status-downgraded-border bg-status-downgraded-bg/75 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-2.5">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-downgraded" />
                  <div className="text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-status-downgraded">
                        X-AGY-Budget-Action: downgraded
                      </span>
                      <span className="font-mono-tabular font-semibold text-ink-primary">
                        {lastOutcome.requestedModel} → {lastOutcome.servedModel}
                      </span>
                    </div>
                    <p className="mt-0.5 text-ink-secondary">
                      Utilization ≥90%
                      {lastOutcome.triggeredScope
                        ? ` on ${formatScopeLabel(lastOutcome.triggeredScope)}`
                        : ''}
                      . Transparently served by economy Flash tier at{' '}
                      <strong className="font-mono-tabular text-ink-primary">
                        {formatCurrency(lastOutcome.usage.estimatedUsd, 4)}
                      </strong>
                      .
                    </p>
                  </div>
                </div>
                {lastOutcome.traceId ? (
                  <button
                    type="button"
                    id="sim-inspect-trace-btn"
                    onClick={() =>
                      setTraceDrawer({
                        traceId: lastOutcome.traceId,
                        spans: lastOutcome.spans,
                      })
                    }
                    className="ledger-btn-secondary shrink-0 text-xs"
                  >
                    <Activity className="h-3.5 w-3.5 text-accent" />
                    Inspect OTel Trace
                  </button>
                ) : null}
              </div>
            </section>
          ) : (
            <section
              data-testid="sim-allow-banner"
              className="ledger-surface border-status-healthy-border bg-status-healthy-bg/65 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 text-xs">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-status-healthy" />
                  <span className="font-mono-tabular font-semibold text-status-healthy">
                    HTTP {lastOutcome.httpStatus} · ALLOW
                  </span>
                  <span className="font-mono-tabular text-ink-primary">
                    {lastOutcome.servedModel}
                  </span>
                  <span className="text-border-strong">·</span>
                  <span className="font-mono-tabular text-ink-secondary">
                    {formatCurrency(lastOutcome.usage.estimatedUsd, 4)} ·{' '}
                    {formatLatency(lastOutcome.latencyMs)}
                  </span>
                </div>
                {lastOutcome.traceId ? (
                  <button
                    type="button"
                    id="sim-inspect-trace-btn"
                    data-testid="sim-inspect-trace-btn"
                    onClick={() =>
                      setTraceDrawer({
                        traceId: lastOutcome.traceId,
                        spans: lastOutcome.spans,
                      })
                    }
                    className="ledger-btn-secondary shrink-0 text-xs"
                  >
                    <Activity className="h-3.5 w-3.5 text-accent" />
                    Inspect OTel Trace
                  </button>
                ) : null}
              </div>
            </section>
          )
        ) : null}

        {/* Live Streaming SSE Console */}
        <section className="ledger-surface overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle/60 px-4 py-3">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-accent" />
              <h2 className="text-[13.5px] font-semibold text-ink-primary">
                Live SSE Stream Console
              </h2>
              {streaming ? (
                <StatusTag label="STREAMING SSE" tone="healthy" mono />
              ) : lastOutcome ? (
                <BudgetDecisionTag decision={lastOutcome.budgetAction} />
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              {Object.keys(liveHeaders).length > 0 ? (
                <button
                  type="button"
                  id="sim-toggle-headers"
                  onClick={() => setShowHeaders((v) => !v)}
                  className="text-xs font-medium text-ink-secondary hover:text-ink-primary"
                >
                  {showHeaders ? 'Hide' : 'Show'} X-AGY Headers
                </button>
              ) : null}
            </div>
          </div>

          {/* Model Armor SDP Verdict Strip */}
          {lastOutcome ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-4 py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Shield className="h-3.5 w-3.5 text-ink-muted" />
                <span className="font-medium text-ink-secondary">Model Armor SDP:</span>
                <ModelArmorVerdictTag verdict={lastOutcome.modelArmorVerdict} />
                {lastOutcome.detectedFindings.map((finding) => (
                  <StatusTag key={finding} label={finding} tone="alert" mono />
                ))}
              </div>
              <div className="flex items-center gap-3 font-mono-tabular text-[11px] text-ink-muted">
                <span>In {formatTokens(lastOutcome.usage.inputTokens)}</span>
                <span>Cache {formatTokens(lastOutcome.usage.cachedInputTokens)}</span>
                <span>Out {formatTokens(lastOutcome.usage.outputTokens)}</span>
                <span className="font-semibold text-ink-primary">
                  {formatCurrency(lastOutcome.usage.estimatedUsd, 4)}
                </span>
              </div>
            </div>
          ) : null}

          {/* Collapsible X-AGY Response Headers */}
          {showHeaders && Object.keys(liveHeaders).length > 0 ? (
            <div className="border-b border-border bg-surface-subtle/50 px-4 py-3 font-mono-tabular text-[11px]">
              <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                {Object.entries(liveHeaders)
                  .filter(
                    ([k]) =>
                      k.startsWith('x-agy') ||
                      k === 'content-type' ||
                      k === 'retry-after',
                  )
                  .map(([k, v]) => (
                    <div key={k} className="flex items-baseline gap-2 truncate">
                      <span className="font-semibold text-ink-secondary">{k}:</span>
                      <span className="truncate text-ink-primary">{v}</span>
                    </div>
                  ))}
              </div>
            </div>
          ) : null}

          {/* Stream Output Body */}
          <div
            data-testid="sim-stream-output"
            className="min-h-[220px] max-h-[340px] overflow-y-auto bg-[#FCFBF9] p-4 font-mono-tabular text-xs leading-relaxed text-ink-primary whitespace-pre-wrap"
          >
            {liveStreamText ? (
              <>
                {liveStreamText}
                {streaming ? (
                  <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-accent align-middle" />
                ) : null}
              </>
            ) : lastOutcome?.errorMessage ? (
              <span className="text-status-blocked">{lastOutcome.errorMessage}</span>
            ) : (
              <span className="text-ink-muted">
                Select an engineer and model on the left, then click &ldquo;Send Live Request&rdquo;
                or &ldquo;Simulate Burst ×3&rdquo; to execute real Server-Sent Events traffic
                through the atomic 5-scope budget engine.
              </span>
            )}
          </div>

          {/* Redacted Prompt Comparison when Model Armor SDP masked entities */}
          {lastOutcome?.modelArmorVerdict === 'MASKED' ? (
            <div className="border-t border-status-alert-border bg-status-alert-bg/40 px-4 py-3 text-xs">
              <p className="font-semibold text-status-alert">
                Redacted Prompt Stored in CMEK SOC Audit Plane
              </p>
              <p className="mt-1 font-mono-tabular text-[11.5px] leading-relaxed text-ink-primary">
                {lastOutcome.redactedPrompt}
              </p>
            </div>
          ) : null}
        </section>

        {/* Session Run History */}
        <section className="ledger-surface overflow-hidden">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <h2 className="text-[13.5px] font-semibold text-ink-primary">
              Live Session Execution Ledger
            </h2>
            <span className="font-mono-tabular text-[11px] text-ink-muted">
              {history.length} request{history.length === 1 ? '' : 's'}
            </span>
          </div>
          {history.length === 0 ? (
            <p className="px-4 py-6 text-center text-xs text-ink-muted">
              Executed gateway requests in this session will be listed here with direct OTel trace
              links.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr>
                    <th className="ledger-th">Time</th>
                    <th className="ledger-th">Model Flow</th>
                    <th className="ledger-th">Decision</th>
                    <th className="ledger-th text-right">USD</th>
                    <th className="ledger-th text-right">Trace</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {history.map((item) => (
                    <tr key={item.id} className="hover:bg-surface-hover">
                      <td className="px-3.5 py-2 font-mono-tabular text-[11px] text-ink-muted">
                        {item.timestamp}
                      </td>
                      <td className="px-3.5 py-2 font-mono-tabular text-[11.5px] text-ink-primary">
                        {item.outcome.wasDowngraded ? (
                          <span>
                            {item.outcome.requestedModel}{' '}
                            <span className="text-status-downgraded">→</span>{' '}
                            <strong>{item.outcome.servedModel}</strong>
                          </span>
                        ) : (
                          item.outcome.servedModel
                        )}
                      </td>
                      <td className="px-3.5 py-2">
                        <BudgetDecisionTag decision={item.outcome.budgetAction} />
                      </td>
                      <td className="px-3.5 py-2 text-right font-mono-tabular text-ink-primary">
                        {formatCurrency(item.outcome.usage.estimatedUsd, 4)}
                      </td>
                      <td className="px-3.5 py-2 text-right">
                        {item.outcome.traceId ? (
                          <button
                            type="button"
                            onClick={() =>
                              setTraceDrawer({
                                traceId: item.outcome.traceId,
                                spans: item.outcome.spans,
                              })
                            }
                            className="font-mono-tabular text-[11px] font-medium text-accent hover:underline"
                          >
                            Waterfall
                          </button>
                        ) : (
                          <span className="text-ink-muted">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {/* Drawers */}
      <TraceWaterfallDrawer
        traceId={traceDrawer?.traceId ?? null}
        preloadedSpans={traceDrawer?.spans}
        onClose={() => setTraceDrawer(null)}
      />
      <TopUpDrawer
        target={topUpTarget}
        onClose={() => setTopUpTarget(null)}
        onCompleted={() => void loadData(true)}
      />
    </div>
  );
}
