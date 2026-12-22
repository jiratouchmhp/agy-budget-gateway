import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BudgetStatus,
  BusinessUnitNode,
  GatewaySimulateResult,
  ModelCatalogEntry,
  OrgNode,
  TeamNode,
  TraceSpan,
  UserNode,
} from '@agy/shared';
import { ChevronDown, ChevronUp, Play, RefreshCw } from 'lucide-react';
import {
  getModels,
  getPaginatedUsers,
  simulateGatewayRequest,
  streamGatewayRequest,
  type LiveGatewayStreamOutcome,
} from '../../api/client';
import { Link, useRoute } from '../../router';
import { useSession } from '../../session';
import {
  formatDisplayCurrency,
  formatLatency,
  formatModelRate,
  formatPercent,
  formatProviderLabel,
  formatScopeLabel,
  formatTokens,
  pluralize,
} from '../../utils/format';
import { AsyncScopePicker } from '../AsyncScopePicker';
import { BudgetBar } from '../BudgetBar';
import { BudgetDecisionTag, ModelArmorVerdictTag, StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { TopUpDrawer, type TopUpDrawerTarget } from '../TopUpDrawer';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { EmptyNote, LoadError, Section, Skeleton, linkClass } from '../ui/Page';

interface FlattenedUser {
  user: UserNode;
  team: TeamNode;
  bu: BusinessUnitNode;
  org: OrgNode;
}

interface PromptPreset {
  id: string;
  label: string;
  recommendedModelId?: string;
  prompt: string;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  thinkingTokens: number;
}

const TEST_PRESETS: PromptPreset[] = [
  {
    id: 'quick-check',
    label: 'Quick response check',
    recommendedModelId: 'gemini-4-hydrogen',
    prompt:
      'Reply in one short sentence confirming the model is ready and summarize why clear AI budgets help engineering teams.',
    inputTokens: 16_000,
    cachedTokens: 10_000,
    outputTokens: 1_800,
    thinkingTokens: 0,
  },
  {
    id: 'budget-downgrade',
    label: 'Test 90% auto-downgrade',
    recommendedModelId: 'gemini-4-neon',
    prompt:
      'Compare prompt caching and automatic 90% model switching for keeping monthly AI spending predictable in three short bullet points.',
    inputTokens: 120_000,
    cachedTokens: 18_000,
    outputTokens: 12_000,
    thinkingTokens: 8_000,
  },
  {
    id: 'prompt-protection',
    label: 'Test prompt masking (sample ID)',
    prompt:
      'Verification test: a sample support note mentions test SSN 123-45-6780 and test email audit-test@company.example.com. Confirm receipt in one sentence without repeating sensitive details.',
    inputTokens: 14_000,
    cachedTokens: 6_000,
    outputTokens: 1_200,
    thinkingTokens: 0,
  },
];

type TestOutcome = LiveGatewayStreamOutcome | GatewaySimulateResult;

interface SessionRunItem {
  id: string;
  timestamp: string;
  userName: string;
  outcome: TestOutcome;
}

function modelDisplayName(models: readonly ModelCatalogEntry[], modelId: string): string {
  return models.find((m) => m.modelId === modelId)?.displayName ?? modelId;
}

export function ModelTest() {
  const { route, setParams } = useRoute();
  const { capabilities, email, role, userId, buId, tree, reloadTree } = useSession();
  const { pushToast } = useToast();

  const isLiveGateway = capabilities.liveGatewayConnected === true;
  const queryModelId = route.params.q?.trim() ?? '';

  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [selfUser, setSelfUser] = useState<UserNode | null>(null);
  const [selectedUser, setSelectedUser] = useState<UserNode | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedModelId, setSelectedModelId] = useState(queryModelId || 'gemini-4-hydrogen');
  const [prompt, setPrompt] = useState(TEST_PRESETS[0].prompt);
  const [inputTokens, setInputTokens] = useState(TEST_PRESETS[0].inputTokens);
  const [cachedTokens, setCachedTokens] = useState(TEST_PRESETS[0].cachedTokens);
  const [outputTokens, setOutputTokens] = useState(TEST_PRESETS[0].outputTokens);
  const [thinkingTokens, setThinkingTokens] = useState(TEST_PRESETS[0].thinkingTokens);
  const [showSampleTokens, setShowSampleTokens] = useState(false);

  const [running, setRunning] = useState(false);
  const [burstStep, setBurstStep] = useState<string | null>(null);
  const [liveStreamText, setLiveStreamText] = useState('');
  const [liveHeaders, setLiveHeaders] = useState<Record<string, string>>({});
  const [lastOutcome, setLastOutcome] = useState<TestOutcome | null>(null);
  const [history, setHistory] = useState<SessionRunItem[]>([]);
  const [showHeaders, setShowHeaders] = useState(false);

  const [traceDrawer, setTraceDrawer] = useState<{ traceId: string; spans?: TraceSpan[] } | null>(
    null,
  );
  const [topUpTarget, setTopUpTarget] = useState<TopUpDrawerTarget | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const selectedUserRef = useRef<UserNode | null>(null);
  selectedUserRef.current = selectedUser;
  const selfUserRef = useRef<UserNode | null>(null);
  selfUserRef.current = selfUser;

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const selfEmail = email?.trim().toLowerCase() ?? null;
      const [modelsList, usersPage] = await Promise.all([
        getModels(),
        getPaginatedUsers({
          q: selfEmail || undefined,
          page: 1,
          pageSize: 20,
          sortBy: 'spend_desc',
        }),
      ]);

      const enabledModels = modelsList
        .filter((item) => item.enabled)
        .sort((a, b) => {
          if (a.provider === 'google' && b.provider !== 'google') return -1;
          if (a.provider !== 'google' && b.provider === 'google') return 1;
          return a.displayName.localeCompare(b.displayName);
        });
      const availableModels = enabledModels.length > 0 ? enabledModels : modelsList;
      setModels(availableModels);

      // If searching by self email yielded no matches (e.g. dev account), fall back to top active user
      let resolvedUsers = usersPage.items;
      if (resolvedUsers.length === 0 && selfEmail) {
        const fallbackPage = await getPaginatedUsers({
          page: 1,
          pageSize: 15,
          sortBy: 'spend_desc',
        });
        resolvedUsers = fallbackPage.items;
      }

      const foundSelf = selfEmail
        ? (resolvedUsers.find((u) => u.email.toLowerCase() === selfEmail) ?? null)
        : null;
      if (foundSelf) setSelfUser(foundSelf);

      if (!selectedUserRef.current) {
        const preferred =
          foundSelf ??
          resolvedUsers.find((u) => u.userStatus === 'active') ??
          resolvedUsers[0] ??
          null;
        setSelectedUser(preferred);
      }

      setSelectedModelId((prev) => {
        if (queryModelId && availableModels.some((item) => item.modelId === queryModelId)) {
          return queryModelId;
        }
        if (availableModels.some((item) => item.modelId === prev)) return prev;
        return (
          availableModels.find((item) => item.modelId === 'gemini-4-hydrogen')?.modelId ??
          availableModels[0]?.modelId ??
          'gemini-4-hydrogen'
        );
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Test setup could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [email, queryModelId]);

  useEffect(() => {
    void loadInitial();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadInitial]);

  // Keep selected model synchronized if URL ?q=<modelId> changes
  useEffect(() => {
    if (queryModelId && models.some((m) => m.modelId === queryModelId)) {
      setSelectedModelId(queryModelId);
    }
  }, [queryModelId, models]);

  const refreshSelectedUserAndTree = useCallback(async () => {
    const current = selectedUserRef.current;
    await Promise.all([
      reloadTree(),
      current
        ? getPaginatedUsers({ q: current.email, page: 1, pageSize: 10 })
            .then((res) => {
              const updated = res.items.find((u) => u.userId === current.userId);
              if (updated) {
                setSelectedUser(updated);
                if (selfUserRef.current?.userId === updated.userId) {
                  setSelfUser(updated);
                }
              }
            })
            .catch(() => {})
        : Promise.resolve(),
    ]);
  }, [reloadTree]);

  const currentCtx = useMemo<FlattenedUser | null>(() => {
    if (!tree || !selectedUser) return null;
    for (const org of tree.organizations) {
      for (const bu of org.businessUnits) {
        for (const team of bu.teams) {
          if (team.teamId === selectedUser.teamId) {
            return { user: selectedUser, team, bu, org };
          }
        }
      }
    }
    const org = tree.organizations[0];
    const bu = org?.businessUnits[0];
    const team = bu?.teams[0];
    return org && bu && team ? { user: selectedUser, team, bu, org } : null;
  }, [tree, selectedUser]);

  function applyPreset(preset: PromptPreset) {
    setPrompt(preset.prompt);
    setInputTokens(preset.inputTokens);
    setCachedTokens(preset.cachedTokens);
    setOutputTokens(preset.outputTokens);
    setThinkingTokens(preset.thinkingTokens);
    if (preset.recommendedModelId && models.some((m) => m.modelId === preset.recommendedModelId)) {
      setSelectedModelId(preset.recommendedModelId);
      setParams({ q: preset.recommendedModelId });
    }
  }

  async function executeSingleRequest(): Promise<TestOutcome | null> {
    if (!currentCtx) return null;
    setLiveStreamText('');
    setLiveHeaders({});

    let outcome: TestOutcome;
    if (isLiveGateway) {
      outcome = await simulateGatewayRequest({
        userId: currentCtx.user.userId,
        modelId: selectedModelId,
        prompt: prompt.trim() || TEST_PRESETS[0].prompt,
        clientSurface: 'ops-live-console',
        stream: false,
      });
      setLiveStreamText(outcome.responseText);
    } else {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      outcome = await streamGatewayRequest({
        userId: currentCtx.user.userId,
        modelId: selectedModelId,
        prompt: prompt.trim() || TEST_PRESETS[0].prompt,
        simulatedInputTokens: inputTokens,
        simulatedCachedTokens: cachedTokens,
        simulatedOutputTokens: outputTokens,
        simulatedThinkingTokens: thinkingTokens,
        clientSurface: 'ops-simulator',
        signal: controller.signal,
        onHeaders: (hdrs) => setLiveHeaders(hdrs),
        onChunk: (_delta, accumulated) => setLiveStreamText(accumulated),
      });
    }

    setLastOutcome(outcome);
    setLiveHeaders(outcome.responseHeaders);
    setHistory((prev) => [
      {
        id: `${outcome.requestId}-${Date.now()}`,
        timestamp: new Date().toLocaleTimeString('en-US', { hour12: false }),
        userName: currentCtx.user.displayName,
        outcome,
      },
      ...prev.slice(0, 14),
    ]);

    await refreshSelectedUserAndTree();
    return outcome;
  }

  async function handleSend() {
    if (!currentCtx || running) return;
    setRunning(true);
    setBurstStep(null);
    try {
      const outcome = await executeSingleRequest();
      if (!outcome) return;
      if (outcome.budgetAction === 'BLOCK' || outcome.httpStatus === 429) {
        pushToast({
          variant: 'error',
          title: 'Request stopped at the budget cap',
          description: outcome.errorMessage ?? 'Approve extra budget to continue.',
        });
      } else if (outcome.wasDowngraded) {
        pushToast({
          variant: 'warning',
          title: `Moved to ${modelDisplayName(models, outcome.servedModel)}`,
          description: `Request ran on a cheaper model at ${formatDisplayCurrency(outcome.usage.estimatedUsd, { decimals: 4 })}.`,
        });
      } else if (outcome.modelArmorVerdict === 'MASKED') {
        pushToast({
          variant: 'info',
          title: 'Sensitive details were masked by Model Armor',
          description:
            outcome.detectedFindings.length > 0
              ? `Redacted: ${outcome.detectedFindings.join(', ')}`
              : 'Sensitive details were masked before sending the prompt.',
        });
      } else if (outcome.httpStatus >= 400) {
        pushToast({
          variant: 'error',
          title: `Request returned status ${outcome.httpStatus}`,
          description: outcome.errorMessage ?? 'The model provider did not complete the request.',
        });
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        pushToast({
          variant: 'error',
          title: 'Test request failed',
          description: err instanceof Error ? err.message : 'Could not reach the gateway.',
        });
      }
    } finally {
      setRunning(false);
    }
  }

  async function handleRunBurst() {
    if (!currentCtx || running || isLiveGateway) return;
    setRunning(true);
    try {
      for (let i = 1; i <= 3; i += 1) {
        setBurstStep(`Sending ${i} of 3…`);
        const outcome = await executeSingleRequest();
        if (!outcome || outcome.httpStatus === 429 || outcome.httpStatus === 401) break;
        if (i < 3) await new Promise((r) => window.setTimeout(r, 250));
      }
      pushToast({
        variant: 'info',
        title: 'Three test requests finished',
        description: 'Check the updated budget bars and test history.',
      });
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        pushToast({
          variant: 'error',
          title: 'Test batch stopped early',
          description: err instanceof Error ? err.message : 'Request error',
        });
      }
    } finally {
      setBurstStep(null);
      setRunning(false);
    }
  }

  if (loading && !models.length) {
    return (
      <div className="grid grid-cols-1 gap-8 xl:grid-cols-12">
        <div className="space-y-4 xl:col-span-5">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
        <div className="space-y-4 xl:col-span-7">
          <Skeleton className="h-80 w-full" />
        </div>
      </div>
    );
  }

  if (error && !models.length) {
    return <LoadError what="Model tester" detail={error} onRetry={() => void loadInitial()} />;
  }

  if (!tree || !currentCtx) {
    return (
      <EmptyNote
        title="No people available to test as"
        body="Add at least one person in People before sending a test request."
      />
    );
  }

  const selectedModel = models.find((m) => m.modelId === selectedModelId) ?? null;
  const isRunningAsSelf = Boolean(
    (selfUser && currentCtx.user.userId === selfUser.userId) ||
      (!selfUser && email && currentCtx.user.email.toLowerCase() === email.trim().toLowerCase()),
  );
  const isTestingAsOther = Boolean(
    (selfUser && currentCtx.user.userId !== selfUser.userId) ||
      (!selfUser && email && currentCtx.user.email.toLowerCase() !== email.trim().toLowerCase()),
  );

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
      label: 'Daily personal cap',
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
      label: `Monthly personal (${currentCtx.user.displayName})`,
      spend: currentCtx.user.monthlySpendUsd,
      limit: currentCtx.user.effectiveLimitUsd,
      pct: currentCtx.user.utilizationPct,
      status: currentCtx.user.status,
    },
    {
      key: 'team_monthly',
      label: `Team (${currentCtx.team.name})`,
      spend: currentCtx.team.monthlySpendUsd,
      limit: currentCtx.team.effectiveLimitUsd,
      pct: currentCtx.team.utilizationPct,
      status: currentCtx.team.status,
    },
    {
      key: 'bu_monthly',
      label: `Unit (${currentCtx.bu.name})`,
      spend: currentCtx.bu.monthlySpendUsd,
      limit: currentCtx.bu.effectiveLimitUsd,
      pct: currentCtx.bu.utilizationPct,
      status: currentCtx.bu.status,
    },
    {
      key: 'org_monthly',
      label: `Organization (${currentCtx.org.name})`,
      spend: currentCtx.org.monthlySpendUsd,
      limit: currentCtx.org.effectiveLimitUsd,
      pct: currentCtx.org.utilizationPct,
      status: currentCtx.org.status,
    },
  ];

  const normalizedHeaders = Object.entries(liveHeaders).filter(([k]) => {
    const lower = k.toLowerCase();
    return lower.startsWith('x-agy') || lower === 'content-type' || lower === 'retry-after';
  });

  const chargedBudgetLabel = lastOutcome?.triggeredScope
    ? formatScopeLabel(lastOutcome.triggeredScope)
    : `${currentCtx.user.displayName} · ${currentCtx.team.name}`;

  return (
    <div className="space-y-6" data-testid="simulator-page">
      {/* Plain live vs local stand-in disclosure */}
      <div
        data-testid="model-test-mode-notice"
        className="flex flex-wrap items-center justify-between gap-2 border-y border-line py-3 text-body"
      >
        <p className="text-mid">
          {isLiveGateway ? (
            <>
              <strong className="font-semibold text-ink">Live gateway connected.</strong> Test
              requests call the real model provider, count toward the selected person&apos;s budget,
              and incur real provider charges.
            </>
          ) : (
            <>
              <strong className="font-semibold text-ink">Local stand-in mode.</strong> Test requests
              run against the local budget engine without calling an external provider or spending
              real money.
            </>
          )}
        </p>
        <StatusTag
          label={isLiveGateway ? 'Live gateway' : 'Local stand-in'}
          tone={isLiveGateway ? 'healthy' : 'neutral'}
        />
      </div>

      <div className="grid grid-cols-1 gap-8 xl:grid-cols-12">
        {/* Left: Request builder & budget bars */}
        <div className="space-y-8 xl:col-span-5">
          <Section title="Test request">
            <div className="space-y-4">
              {/* Person picker */}
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label htmlFor="scope-picker-trigger" className="text-small font-medium text-mid">
                    Person
                  </label>
                  {isRunningAsSelf ? (
                    <span className="text-caption text-muted">Testing as yourself</span>
                  ) : selfUser ? (
                    <button
                      type="button"
                      id="sim-run-as-me-btn"
                      data-testid="sim-run-as-me-btn"
                      onClick={() => setSelectedUser(selfUser)}
                      className={linkClass}
                    >
                      Test as myself
                    </button>
                  ) : null}
                </div>
                <AsyncScopePicker
                  tree={tree}
                  value={{
                    scopeType: 'user',
                    scopeId: currentCtx.user.userId,
                    label: currentCtx.user.displayName,
                  }}
                  allowedScopeTypes={['user']}
                  onChange={(next) => {
                    if (next.user) setSelectedUser(next.user);
                  }}
                />
                <p className="mt-1 text-caption text-muted">
                  {currentCtx.user.email} · {currentCtx.bu.name} / {currentCtx.team.name}
                </p>

                {isTestingAsOther ? (
                  <div
                    role="alert"
                    data-testid="simulator-impersonation-notice"
                    className="mt-2.5 border-l-2 border-status-alert pl-3 text-small text-mid"
                  >
                    <p className="font-medium text-status-alert">
                      Testing as {currentCtx.user.displayName}
                    </p>
                    <p className="mt-0.5">
                      Spend counts against their personal, team, and unit budgets, and this test is
                      recorded in Admin changes.
                    </p>
                  </div>
                ) : null}
              </div>

              {/* Model selector */}
              <div>
                <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2">
                  <label htmlFor="sim-model-select" className="text-small font-medium text-mid">
                    Model
                  </label>
                  {selectedModel ? (
                    <span className="font-mono-tabular text-caption text-muted">
                      {formatModelRate(selectedModel.inputUsdPer1m)} in /{' '}
                      {formatModelRate(selectedModel.outputUsdPer1m)} out per 1M
                    </span>
                  ) : null}
                </div>
                <select
                  id="sim-model-select"
                  data-testid="sim-model-select"
                  value={selectedModelId}
                  onChange={(e) => {
                    setSelectedModelId(e.target.value);
                    setParams({ q: e.target.value });
                  }}
                  className="ledger-input"
                >
                  {models.map((m) => (
                    <option key={m.modelId} value={m.modelId}>
                      {m.displayName} — {formatProviderLabel(m.provider)}
                    </option>
                  ))}
                </select>
                {selectedModel?.downgradeTargetModelId ? (
                  <p className="mt-1 text-caption text-muted">
                    At 90% of a budget cap, switches to{' '}
                    <span className="font-medium text-ink">
                      {modelDisplayName(models, selectedModel.downgradeTargetModelId)}
                    </span>
                    .
                  </p>
                ) : (
                  <p className="mt-1 text-caption text-muted">
                    Lowest-cost tier (not switched further at 90% budget).
                  </p>
                )}
              </div>

              {/* Quick sample prompts */}
              <div>
                <p className="mb-1.5 text-small font-medium text-mid">Sample prompts</p>
                <div className="flex flex-wrap gap-2">
                  {TEST_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      id={`sim-preset-${preset.id}`}
                      data-testid={`sim-preset-${preset.id}`}
                      onClick={() => applyPreset(preset)}
                      className="ledger-btn-secondary text-caption"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Prompt textarea */}
              <div>
                <label htmlFor="sim-prompt-textarea" className="ledger-label whitespace-normal">
                  Prompt
                </label>
                <textarea
                  id="sim-prompt-textarea"
                  data-testid="sim-prompt-textarea"
                  rows={3}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  className="ledger-input resize-y leading-relaxed"
                />
              </div>

              {/* Local stand-in token size controls */}
              {!isLiveGateway ? (
                <div className="border-t border-line pt-3">
                  <button
                    type="button"
                    id="sim-toggle-tokens"
                    aria-expanded={showSampleTokens}
                    onClick={() => setShowSampleTokens((v) => !v)}
                    className="flex w-full items-center justify-between text-small text-mid hover:text-ink"
                  >
                    <span>
                      Sample size:{' '}
                      <span className="font-mono-tabular font-medium text-ink">
                        {formatTokens(inputTokens)} in · {formatTokens(cachedTokens)} cached ·{' '}
                        {formatTokens(outputTokens)} out
                      </span>
                    </span>
                    {showSampleTokens ? (
                      <ChevronUp className="size-4 shrink-0" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="size-4 shrink-0" aria-hidden="true" />
                    )}
                  </button>
                  {showSampleTokens ? (
                    <div className="mt-3 grid grid-cols-2 gap-3">
                      <div>
                        <label htmlFor="sim-input-tokens" className="ledger-label whitespace-normal">
                          Input tokens
                        </label>
                        <input
                          id="sim-input-tokens"
                          type="number"
                          min="100"
                          step="1000"
                          value={inputTokens}
                          onChange={(e) => setInputTokens(Number(e.target.value) || 0)}
                          className="ledger-input font-mono-tabular"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="sim-cached-tokens"
                          className="ledger-label whitespace-normal"
                        >
                          Cached tokens
                        </label>
                        <input
                          id="sim-cached-tokens"
                          type="number"
                          min="0"
                          step="1000"
                          value={cachedTokens}
                          onChange={(e) => setCachedTokens(Number(e.target.value) || 0)}
                          className="ledger-input font-mono-tabular"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="sim-output-tokens"
                          className="ledger-label whitespace-normal"
                        >
                          Output tokens
                        </label>
                        <input
                          id="sim-output-tokens"
                          type="number"
                          min="50"
                          step="500"
                          value={outputTokens}
                          onChange={(e) => setOutputTokens(Number(e.target.value) || 0)}
                          className="ledger-input font-mono-tabular"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="sim-thinking-tokens"
                          className="ledger-label whitespace-normal"
                        >
                          Reasoning tokens
                        </label>
                        <input
                          id="sim-thinking-tokens"
                          type="number"
                          min="0"
                          step="500"
                          value={thinkingTokens}
                          onChange={(e) => setThinkingTokens(Number(e.target.value) || 0)}
                          className="ledger-input font-mono-tabular"
                        />
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Submit actions */}
              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                <button
                  type="button"
                  id="sim-send-btn"
                  data-testid="sim-send-btn"
                  disabled={running}
                  onClick={() => void handleSend()}
                  className="ledger-btn-primary"
                >
                  {running ? (
                    <RefreshCw className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Play className="size-3.5" aria-hidden="true" />
                  )}
                  {running && !burstStep ? 'Sending…' : 'Send test request'}
                </button>
                {!isLiveGateway ? (
                  <button
                    type="button"
                    id="sim-burst-btn"
                    data-testid="sim-burst-btn"
                    disabled={running}
                    onClick={() => void handleRunBurst()}
                    className="ledger-btn-secondary"
                  >
                    {burstStep ?? 'Run 3 requests'}
                  </button>
                ) : null}
              </div>
            </div>
          </Section>

          {/* Budgets checked for this person */}
          <Section
            title="Budgets checked for this person"
            hint="The tightest budget applies first."
            testId="sim-five-scopes"
          >
            <div className="space-y-3.5 border-t border-line pt-3.5">
              {scopeBars.map((bar) => (
                <div key={bar.key} className="space-y-1">
                  <div className="flex flex-wrap items-baseline justify-between gap-2 text-small">
                    <span className="font-medium text-mid">{bar.label}</span>
                    <span className="font-mono-tabular text-caption">
                      <strong className="font-semibold text-ink">
                        {formatDisplayCurrency(bar.spend, { decimals: 2 })}
                      </strong>
                      <span className="text-muted">
                        {' '}
                        /{' '}
                        {bar.limit !== null
                          ? formatDisplayCurrency(bar.limit, { decimals: 0 })
                          : 'No cap'}
                      </span>
                      {bar.limit !== null ? (
                        <span className="ml-1.5 text-mid">({formatPercent(bar.pct, 0)})</span>
                      ) : null}
                    </span>
                  </div>
                  <BudgetBar utilizationPct={bar.pct} status={bar.status} compact />
                </div>
              ))}
            </div>
          </Section>
        </div>

        {/* Right: Answer, cost, guardrails, and history */}
        <div className="space-y-8 xl:col-span-7">
          {/* Verdict & metrics when a result exists */}
          {lastOutcome ? (
            <section
              data-testid={
                lastOutcome.budgetAction === 'BLOCK' || lastOutcome.httpStatus === 429
                  ? 'sim-block-banner'
                  : lastOutcome.wasDowngraded
                    ? 'sim-downgrade-banner'
                    : lastOutcome.httpStatus >= 400
                      ? 'sim-error-banner'
                      : 'sim-allow-banner'
              }
              className="space-y-4 border-y border-line py-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <BudgetDecisionTag
                    decision={lastOutcome.budgetAction}
                    httpStatus={lastOutcome.httpStatus}
                  />
                  <span className="text-body font-semibold text-ink">
                    {lastOutcome.wasDowngraded
                      ? `${modelDisplayName(models, lastOutcome.requestedModel)} → ${modelDisplayName(models, lastOutcome.servedModel)}`
                      : modelDisplayName(models, lastOutcome.servedModel)}
                  </span>
                  <span className="text-small text-muted">
                    HTTP {lastOutcome.httpStatus}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-3">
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
                      className={linkClass}
                    >
                      Inspect trace
                    </button>
                  ) : null}

                  {lastOutcome.budgetAction === 'BLOCK' || lastOutcome.httpStatus === 429 ? (
                    <>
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
                        className="ledger-btn-secondary"
                      >
                        Grant extra budget
                      </button>
                      <Link
                        to={{ page: 'inbox', params: { kind: 'request' } }}
                        data-testid="sim-jump-topups-btn"
                        className={linkClass}
                      >
                        Open budget requests
                      </Link>
                    </>
                  ) : null}
                </div>
              </div>

              {lastOutcome.errorMessage ? (
                <p className="text-body text-status-blocked">{lastOutcome.errorMessage}</p>
              ) : null}

              {/* Exact cost, budget charged, tokens, guardrails */}
              <div className="grid grid-cols-2 gap-4 pt-1 sm:grid-cols-4">
                <div>
                  <p className="text-caption text-muted">Exact cost</p>
                  <p className="mt-0.5 font-mono-tabular text-body font-semibold text-ink">
                    {formatDisplayCurrency(lastOutcome.usage.estimatedUsd, { decimals: 4 })}
                  </p>
                  <p className="text-caption text-muted">
                    {formatTokens(lastOutcome.usage.inputTokens)} in ·{' '}
                    {formatTokens(lastOutcome.usage.outputTokens)} out
                  </p>
                </div>
                <div>
                  <p className="text-caption text-muted">Budget charged</p>
                  <p className="mt-0.5 text-body font-medium text-ink">{chargedBudgetLabel}</p>
                  {lastOutcome.usage.cachedInputTokens > 0 ? (
                    <p className="text-caption text-positive">
                      {formatTokens(lastOutcome.usage.cachedInputTokens)} cached
                    </p>
                  ) : null}
                </div>
                <div>
                  <p className="text-caption text-muted">Response time</p>
                  <p className="mt-0.5 font-mono-tabular text-body font-semibold text-ink">
                    {formatLatency(lastOutcome.latencyMs)}
                  </p>
                </div>
                <div>
                  <p className="text-caption text-muted">Prompt protection</p>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                    <ModelArmorVerdictTag verdict={lastOutcome.modelArmorVerdict} />
                    {lastOutcome.detectedFindings.map((finding) => (
                      <StatusTag key={finding} label={finding} tone="alert" />
                    ))}
                  </div>
                </div>
              </div>
            </section>
          ) : null}

          {/* Answer output */}
          <Section
            title="Response"
            action={
              normalizedHeaders.length > 0 ? (
                <button
                  type="button"
                  id="sim-toggle-headers"
                  aria-expanded={showHeaders}
                  onClick={() => setShowHeaders((v) => !v)}
                  className={linkClass}
                >
                  {showHeaders ? 'Hide headers' : `Show headers (${normalizedHeaders.length})`}
                </button>
              ) : null
            }
          >
            {showHeaders && normalizedHeaders.length > 0 ? (
              <div className="mb-3 rounded-lg border border-line bg-paper p-3 font-code text-caption">
                <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                  {normalizedHeaders.map(([k, v]) => (
                    <div key={k} className="min-w-0 break-all">
                      <span className="font-semibold text-mid">{k}:</span>{' '}
                      <span className="text-ink">{v}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div
              data-testid="sim-stream-output"
              className="min-h-[180px] max-h-[340px] overflow-y-auto rounded-xl border border-line bg-paper p-4 text-body leading-relaxed whitespace-pre-wrap text-ink"
            >
              {running && isLiveGateway && !liveStreamText ? (
                <span className="inline-flex items-center gap-2 text-mid">
                  <RefreshCw className="size-4 animate-spin text-plot" aria-hidden="true" />
                  Waiting for model response…
                </span>
              ) : liveStreamText ? (
                liveStreamText
              ) : lastOutcome?.errorMessage ? (
                <span className="text-status-blocked">{lastOutcome.errorMessage}</span>
              ) : (
                <span className="text-muted">
                  Choose a person and model, then select Send test request to see the answer, exact
                  cost, budget charged, and guardrail checks.
                </span>
              )}
            </div>

            {lastOutcome?.modelArmorVerdict === 'MASKED' && lastOutcome.redactedPrompt ? (
              <div className="mt-3 border-l-2 border-status-alert pl-3 text-small">
                <p className="font-medium text-status-alert">
                  Prompt after Model Armor masking
                </p>
                <p className="mt-1 font-code text-caption text-ink">{lastOutcome.redactedPrompt}</p>
              </div>
            ) : null}
          </Section>

          {/* Session test history */}
          <Section
            title="Recent tests in this session"
            hint={
              history.length > 0 ? pluralize(history.length, 'request') : undefined
            }
          >
            {history.length === 0 ? (
              <p className="border-t border-line py-4 text-body text-muted">
                No test requests sent yet.
              </p>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-line bg-card">
                <table className="w-full border-collapse text-left text-body">
                  <thead>
                    <tr>
                      <th scope="col" className="ledger-th">
                        Time
                      </th>
                      <th scope="col" className="ledger-th">
                        Model
                      </th>
                      <th scope="col" className="ledger-th">
                        Outcome
                      </th>
                      <th scope="col" className="ledger-th text-right">
                        Latency
                      </th>
                      <th scope="col" className="ledger-th text-right">
                        Cost
                      </th>
                      <th scope="col" className="ledger-th text-right">
                        Trace
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {history.map((item) => (
                      <tr key={item.id} className="hover:bg-surface-hover">
                        <td className="px-3.5 py-2.5 font-mono-tabular text-small whitespace-nowrap text-muted">
                          {item.timestamp}
                        </td>
                        <td className="px-3.5 py-2.5 text-small text-ink">
                          {item.outcome.wasDowngraded ? (
                            <span>
                              {modelDisplayName(models, item.outcome.requestedModel)} →{' '}
                              <span className="font-medium">
                                {modelDisplayName(models, item.outcome.servedModel)}
                              </span>
                            </span>
                          ) : (
                            modelDisplayName(models, item.outcome.servedModel)
                          )}
                        </td>
                        <td className="px-3.5 py-2.5 whitespace-nowrap">
                          <BudgetDecisionTag
                            decision={item.outcome.budgetAction}
                            httpStatus={item.outcome.httpStatus}
                          />
                        </td>
                        <td className="px-3.5 py-2.5 text-right font-mono-tabular text-small whitespace-nowrap text-mid">
                          {formatLatency(item.outcome.latencyMs)}
                        </td>
                        <td className="px-3.5 py-2.5 text-right font-mono-tabular text-small whitespace-nowrap text-ink">
                          {formatDisplayCurrency(item.outcome.usage.estimatedUsd, { decimals: 4 })}
                        </td>
                        <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                          {item.outcome.traceId ? (
                            <button
                              type="button"
                              onClick={() =>
                                setTraceDrawer({
                                  traceId: item.outcome.traceId,
                                  spans: item.outcome.spans,
                                })
                              }
                              className={linkClass}
                            >
                              View
                            </button>
                          ) : (
                            <span className="text-small text-muted">None</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
        </div>
      </div>

      <TraceWaterfallDrawer
        traceId={traceDrawer?.traceId ?? null}
        preloadedSpans={traceDrawer?.spans}
        onClose={() => setTraceDrawer(null)}
      />
      <TopUpDrawer
        target={topUpTarget}
        userRole={role}
        currentUserId={userId}
        currentBuId={buId}
        onClose={() => setTopUpTarget(null)}
        onCompleted={() => void refreshSelectedUserAndTree()}
      />
    </div>
  );
}
