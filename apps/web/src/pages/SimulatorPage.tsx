import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BudgetStatus,
  BusinessUnitNode,
  GatewaySimulateResult,
  HierarchyTreeResponse,
  ModelCatalogEntry,
  OpsCapabilities,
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
  RefreshCw,
  Shield,
  ShieldAlert,
  Sparkles,
  UserCheck,
  Zap,
} from 'lucide-react';
import {
  getHierarchy,
  getModels,
  getPaginatedUsers,
  getPortalWhoAmI,
  simulateGatewayRequest,
  streamGatewayRequest,
  type LiveGatewayStreamOutcome,
} from '../api/client';
import { AsyncScopePicker } from '../components/AsyncScopePicker';
import { BudgetBar } from '../components/BudgetBar';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import { PrelineEmptyState } from '../components/preline/PrelinePrimitives';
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
  formatModelRate,
  formatPercent,
  formatScopeLabel,
  formatTokens,
  pluralize,
} from '../utils/format';

interface SimulatorPageProps {
  capabilities?: OpsCapabilities | null;
  operatorEmail?: string | null;
  onJumpToTopUps: () => void;
}

interface FlattenedUser {
  user: UserNode;
  team: TeamNode;
  bu: BusinessUnitNode;
  org: OrgNode;
}

interface LivePromptPreset {
  id: string;
  label: string;
  badge: string;
  recommendedModelId?: string;
  prompt: string;
}

interface LocalDevPreset extends LivePromptPreset {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  thinkingTokens: number;
}

const LIVE_GATEWAY_PRESETS: LivePromptPreset[] = [
  {
    id: 'hydrogen-check',
    label: 'Quick Gemini 4 Hydrogen latency check',
    badge: 'Gemini 4 1P',
    recommendedModelId: 'gemini-4-hydrogen',
    prompt:
      'Reply in one crisp sentence confirming model readiness and why enterprise AI budget governance matters for engineering teams.',
  },
  {
    id: 'neon-downgrade',
    label: 'Test 90% auto-downgrade (Gemini 4 Neon)',
    badge: 'Neon → Hydrogen',
    recommendedModelId: 'gemini-4-neon',
    prompt:
      'Compare context prompt caching versus 90% automatic model tier cascading for reducing monthly Vertex AI inference spend in 3 concise bullet points.',
  },
  {
    id: 'model-armor-sdp',
    label: 'Test Model Armor SDP masking (synthetic SSN)',
    badge: 'Model Armor SDP',
    prompt:
      'Compliance verification test: a synthetic support case references test SSN 123-45-6780 and test email audit-test@company.example.com. Confirm receipt in one sentence without repeating sensitive identifiers.',
  },
];

const LOCAL_DEV_PRESETS: LocalDevPreset[] = [
  {
    id: 'standard',
    label: 'Standard Gemini 4 Hydrogen check',
    badge: '~18K tok',
    recommendedModelId: 'gemini-4-hydrogen',
    prompt:
      'Refactor the Cloud SQL connection pooling layer to support IAM auth token rotation without dropping inflight transactions. Return concise TypeScript diff notes.',
    inputTokens: 16_000,
    cachedTokens: 10_000,
    outputTokens: 1_800,
    thinkingTokens: 0,
  },
  {
    id: 'heavy-loop',
    label: 'Heavy agentic loop (~120K tokens)',
    badge: '~120K tok',
    recommendedModelId: 'gemini-4-neon',
    prompt:
      'Analyze the 48-file payment reconciliation monorepo, trace micro-USD rounding edge cases across Redis Lua settlement and BigQuery export views, and emit a complete test matrix.',
    inputTokens: 120_000,
    cachedTokens: 18_000,
    outputTokens: 12_000,
    thinkingTokens: 8_000,
  },
  {
    id: 'dlp-test',
    label: 'Model Armor SDP masking (synthetic SSN)',
    badge: 'Model Armor SDP',
    prompt:
      'Debug why synthetic customer onboarding failed for SSN 123-45-6780 using synthetic test email ops-test@company.example.com.',
    inputTokens: 14_000,
    cachedTokens: 6_000,
    outputTokens: 1_200,
    thinkingTokens: 0,
  },
];

type ConsoleOutcome = LiveGatewayStreamOutcome | GatewaySimulateResult;

interface SessionRunItem {
  id: string;
  timestamp: string;
  userEmail: string;
  outcome: ConsoleOutcome;
}

export function SimulatorPage({
  capabilities,
  operatorEmail = null,
  onJumpToTopUps,
}: SimulatorPageProps) {
  const { pushToast } = useToast();
  const isLiveGateway = capabilities?.liveGatewayConnected === true;

  const [tree, setTree] = useState<HierarchyTreeResponse | null>(null);
  const [selfUser, setSelfUser] = useState<UserNode | null>(null);
  const [selectedUser, setSelectedUser] = useState<UserNode | null>(null);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedModelId, setSelectedModelId] = useState('gemini-4-hydrogen');
  const [prompt, setPrompt] = useState(
    isLiveGateway ? LIVE_GATEWAY_PRESETS[0].prompt : LOCAL_DEV_PRESETS[0].prompt,
  );
  const [inputTokens, setInputTokens] = useState(LOCAL_DEV_PRESETS[0].inputTokens);
  const [cachedTokens, setCachedTokens] = useState(LOCAL_DEV_PRESETS[0].cachedTokens);
  const [outputTokens, setOutputTokens] = useState(LOCAL_DEV_PRESETS[0].outputTokens);
  const [thinkingTokens, setThinkingTokens] = useState(LOCAL_DEV_PRESETS[0].thinkingTokens);
  const [showAdvancedTokens, setShowAdvancedTokens] = useState(false);

  const [running, setRunning] = useState(false);
  const [burstStep, setBurstStep] = useState<string | null>(null);
  const [liveStreamText, setLiveStreamText] = useState('');
  const [liveHeaders, setLiveHeaders] = useState<Record<string, string>>({});
  const [lastOutcome, setLastOutcome] = useState<ConsoleOutcome | null>(null);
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

  const loadData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const currentSelected = selectedUserRef.current;
      let resolvedSelfEmail =
        selfUserRef.current?.email?.trim().toLowerCase() ||
        operatorEmail?.trim().toLowerCase() ||
        null;

      if (!resolvedSelfEmail && !selfUserRef.current) {
        const whoami = await getPortalWhoAmI().catch(() => null);
        resolvedSelfEmail =
          whoami?.user?.email?.trim().toLowerCase() ||
          whoami?.email?.trim().toLowerCase() ||
          null;
      }

      const [h, m, usersPage, selfPage] = await Promise.all([
        getHierarchy({ includeUsers: false }),
        getModels(),
        getPaginatedUsers({
          q: currentSelected?.email || undefined,
          page: 1,
          pageSize: 25,
          sortBy: 'spend_desc',
        }),
        resolvedSelfEmail && !selfUserRef.current
          ? getPaginatedUsers({
              q: resolvedSelfEmail,
              page: 1,
              pageSize: 25,
            }).catch(() => null)
          : Promise.resolve(null),
      ]);
      setTree(h);

      // Prefer enabled models sorted with 1P Google models first
      const enabledModels = m
        .filter((item) => item.enabled)
        .sort((a, b) => {
          if (a.provider === 'google' && b.provider !== 'google') return -1;
          if (a.provider !== 'google' && b.provider === 'google') return 1;
          return 0;
        });
      const availableModels = enabledModels.length > 0 ? enabledModels : m;
      setModels(availableModels);

      const foundSelf =
        selfUserRef.current ??
        (resolvedSelfEmail
          ? (selfPage?.items.find((u) => u.email.toLowerCase() === resolvedSelfEmail) ??
            usersPage.items.find((u) => u.email.toLowerCase() === resolvedSelfEmail) ??
            null)
          : null);

      const matched = currentSelected
        ? usersPage.items.find((u) => u.userId === currentSelected.userId)
        : undefined;

      if (foundSelf) {
        if (matched && matched.userId === foundSelf.userId) {
          setSelfUser(matched);
        } else if (!selfUserRef.current) {
          setSelfUser(foundSelf);
        }
      }

      if (matched) {
        setSelectedUser(matched);
      } else if (!currentSelected) {
        // Default to "Run as me" so operators test against their own budget first.
        const preferred =
          foundSelf ??
          usersPage.items.find((u) => u.userStatus === 'active') ??
          usersPage.items[0] ??
          null;
        setSelectedUser(preferred);
      }

      setSelectedModelId((prev) => {
        if (availableModels.some((item) => item.modelId === prev)) return prev;
        return (
          availableModels.find((item) => item.modelId === 'gemini-4-hydrogen')?.modelId ??
          availableModels[0]?.modelId ??
          'gemini-4-hydrogen'
        );
      });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : isLiveGateway
            ? 'Failed to initialize Live LLM Console'
            : 'Failed to initialize gateway simulator',
      );
    } finally {
      setLoading(false);
    }
  }, [isLiveGateway, operatorEmail]);

  useEffect(() => {
    void loadData(false);
    return () => {
      abortRef.current?.abort();
    };
  }, [loadData]);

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

  function applyLivePreset(preset: LivePromptPreset) {
    setPrompt(preset.prompt);
    if (
      preset.recommendedModelId &&
      models.some((m) => m.modelId === preset.recommendedModelId)
    ) {
      setSelectedModelId(preset.recommendedModelId);
    }
  }

  function applyLocalPreset(preset: LocalDevPreset) {
    setPrompt(preset.prompt);
    setInputTokens(preset.inputTokens);
    setCachedTokens(preset.cachedTokens);
    setOutputTokens(preset.outputTokens);
    setThinkingTokens(preset.thinkingTokens);
    if (
      preset.recommendedModelId &&
      models.some((m) => m.modelId === preset.recommendedModelId)
    ) {
      setSelectedModelId(preset.recommendedModelId);
    }
  }

  async function executeSingleRequest(): Promise<ConsoleOutcome | null> {
    if (!currentCtx) return null;

    setLiveStreamText('');
    setLiveHeaders({});

    let outcome: ConsoleOutcome;

    if (isLiveGateway) {
      // REAL Live LiteLLM Enterprise Gateway -> Vertex AI -> Model Armor call (zero mock text!)
      outcome = await simulateGatewayRequest({
        userId: currentCtx.user.userId,
        modelId: selectedModelId,
        prompt:
          prompt.trim() ||
          'Reply in one crisp sentence confirming Vertex AI gateway readiness.',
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
    }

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
    if (!currentCtx || running) return;
    setRunning(true);
    setBurstStep(null);
    try {
      const outcome = await executeSingleRequest();
      if (!outcome) return;
      if (outcome.budgetAction === 'BLOCK' || outcome.httpStatus === 429) {
        pushToast({
          variant: 'error',
          title: 'HTTP 429 — Hard Budget Stop Enforced',
          description: outcome.errorMessage ?? 'Ceiling reached (100%). Approve a top-up to resume.',
        });
      } else if (outcome.wasDowngraded) {
        pushToast({
          variant: 'warning',
          title: `90% Auto-Downgrade: ${outcome.requestedModel} → ${outcome.servedModel}`,
          description: `Request served transparently via economy tier (${formatCurrency(outcome.usage.estimatedUsd, 4)}).`,
        });
      } else if (outcome.modelArmorVerdict === 'MASKED') {
        pushToast({
          variant: 'info',
          title: 'Model Armor SDP Masked Sensitive Entities',
          description:
            outcome.detectedFindings.length > 0
              ? `Findings redacted: ${outcome.detectedFindings.join(', ')}`
              : 'Sensitive identifiers were masked inline by Model Armor SDP.',
        });
      } else if (outcome.httpStatus >= 400) {
        pushToast({
          variant: 'error',
          title: `Gateway returned HTTP ${outcome.httpStatus}`,
          description: outcome.errorMessage ?? 'Upstream inference request did not succeed.',
        });
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        pushToast({
          variant: 'error',
          title: isLiveGateway ? 'Live gateway request failed' : 'Gateway stream failed',
          description: err instanceof Error ? err.message : 'Unable to reach live gateway endpoint',
        });
      }
    } finally {
      setRunning(false);
    }
  }

  async function handleSimulateBurst() {
    if (!currentCtx || running || isLiveGateway) return;
    setRunning(true);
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
      setRunning(false);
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
  const outcomeIsLive = lastOutcome?.executionMode === 'live_gateway';
  const isRunningAsSelf = Boolean(
    (selfUser && currentCtx.user.userId === selfUser.userId) ||
      (!selfUser &&
        operatorEmail &&
        currentCtx.user.email.toLowerCase() === operatorEmail.trim().toLowerCase()),
  );
  const isImpersonatingOther = Boolean(
    (selfUser && currentCtx.user.userId !== selfUser.userId) ||
      (!selfUser &&
        operatorEmail &&
        currentCtx.user.email.toLowerCase() !== operatorEmail.trim().toLowerCase()),
  );
  const normalizedHeaders = Object.entries(liveHeaders).filter(([k]) => {
    const lower = k.toLowerCase();
    return lower.startsWith('x-agy') || lower === 'content-type' || lower === 'retry-after';
  });

  return (
    <div className="grid grid-cols-1 gap-5 xl:grid-cols-12" data-testid="simulator-page">
      {/* LEFT PANEL: Preline CMS Split Request Builder + Live 5-Scope Budget Monitor */}
      <div className="space-y-5 xl:col-span-5">
        <section className="preline-card space-y-4 bg-card p-5">
          <div className="flex flex-wrap items-start justify-between gap-2 border-b border-line pb-3.5">
            <div className="min-w-0">
              <h2 className="text-[14.5px] font-semibold text-ink">
                {isLiveGateway ? 'Live Vertex AI Request Builder' : 'Gateway Request Parameters'}
              </h2>
              <p className="mt-0.5 truncate font-mono-tabular text-[11px] text-muted">
                {isLiveGateway
                  ? `POST /api/v1/gateway/simulate → ${selectedModelId}`
                  : `POST /gateway/v1beta/models/${selectedModelId}:streamGenerateContent?alt=sse`}
              </p>
            </div>
            <StatusTag
              label={isLiveGateway ? 'LIVE VERTEX AI GATEWAY' : 'LOCAL DEV'}
              tone={isLiveGateway ? 'healthy' : 'alert'}
              mono
            />
          </div>

          {/* User Selector (1,000+ user async search picker) */}
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label
                htmlFor="scope-picker-trigger"
                className="text-xs font-medium text-mid"
              >
                {isLiveGateway ? 'Execute As Engineer' : 'Simulate As Engineer'}
              </label>
              {isRunningAsSelf ? (
                <StatusTag label="Run as me" tone="cobalt" />
              ) : selfUser ? (
                <button
                  type="button"
                  id="sim-run-as-me-btn"
                  data-testid="sim-run-as-me-btn"
                  aria-label="Switch test user to yourself"
                  onClick={() => setSelectedUser(selfUser)}
                  className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2 py-0.5 text-[11px] font-medium text-plot transition-colors hover:border-plot hover:bg-accent-subtle"
                >
                  <UserCheck className="h-3 w-3" aria-hidden="true" />
                  Run as me
                </button>
              ) : null}
            </div>
            <AsyncScopePicker
              tree={tree}
              value={{
                scopeType: 'user',
                scopeId: currentCtx.user.userId,
                label: `${currentCtx.user.displayName} (${currentCtx.user.utilizationPct.toFixed(0)}%)`,
              }}
              allowedScopeTypes={['user']}
              onChange={(next) => {
                if (next.user) {
                  setSelectedUser(next.user);
                }
              }}
            />
            <p className="ledger-hint mt-1 font-mono-tabular">
              {currentCtx.user.email} · {currentCtx.bu.name} / {currentCtx.team.name}
            </p>
            {isImpersonatingOther ? (
              <div
                role="alert"
                data-testid="simulator-impersonation-notice"
                className="mt-2.5 flex items-start gap-2 rounded-lg border border-status-alert-border bg-status-alert-bg/65 px-3 py-2 text-[11.5px] leading-relaxed text-ink"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-alert" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <p className="font-semibold text-status-alert">
                    Testing as another user — live spend &amp; audit apply
                  </p>
                  <p className="mt-0.5 text-mid">
                    Requests executed here charge real spend against{' '}
                    <strong className="text-ink">{currentCtx.user.displayName}</strong>
                    &apos;s personal, team, and BU caps, and are recorded in the Admin Audit Trail (
                    <code className="font-mono-tabular">gateway.simulate_as_user</code>).
                  </p>
                  {selfUser ? (
                    <button
                      type="button"
                      onClick={() => setSelectedUser(selfUser)}
                      className="mt-1.5 font-medium text-plot hover:underline"
                    >
                      Switch back to {selfUser.displayName} (Run as me)
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          {/* Model Selector */}
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label htmlFor="sim-model-select" className="text-xs font-medium text-mid">
                Requested Vertex AI Model
              </label>
              {selectedModel ? (
                <span className="font-mono-tabular text-[11px] text-muted">
                  {formatModelRate(selectedModel.inputUsdPer1m)} /{' '}
                  {formatModelRate(selectedModel.outputUsdPer1m)} per 1M
                </span>
              ) : null}
            </div>
            <select
              id="sim-model-select"
              data-testid="sim-model-select"
              aria-label="Requested Vertex AI Model"
              value={selectedModelId}
              onChange={(e) => setSelectedModelId(e.target.value)}
              className="ledger-input font-mono-tabular"
            >
              {models.map((m) => (
                <option key={m.modelId} value={m.modelId}>
                  {m.modelId} — {m.displayName} ({m.provider === 'google' ? '1P' : '3P'})
                </option>
              ))}
            </select>
            {selectedModel?.downgradeTargetModelId ? (
              <p className="ledger-hint font-mono-tabular">
                At ≥90% utilization, auto-downgrades to{' '}
                <span className="font-semibold text-status-downgraded">
                  {selectedModel.downgradeTargetModelId}
                </span>
              </p>
            ) : (
              <p className="ledger-hint">Economy floor model (never downgraded further).</p>
            )}
          </div>

          {/* Prompt Presets */}
          <div>
            <span className="ledger-label">
              {isLiveGateway ? 'Live Verification Presets' : 'Scenario Presets'}
            </span>
            <div className="space-y-1.5">
              {isLiveGateway
                ? LIVE_GATEWAY_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      id={`sim-preset-${preset.id}`}
                      data-testid={`sim-preset-${preset.id}`}
                      onClick={() => applyLivePreset(preset)}
                      className="flex w-full items-center justify-between gap-2 rounded-lg border border-line bg-paper px-3 py-2 text-left text-[11.5px] font-medium text-ink transition-colors hover:border-line-strong hover:bg-well"
                    >
                      <span className="min-w-0 leading-snug">{preset.label}</span>
                      <span className="shrink-0 rounded-full border border-line bg-card px-2 py-0.5 font-mono-tabular text-[10px] font-medium text-muted">
                        {preset.badge}
                      </span>
                    </button>
                  ))
                : LOCAL_DEV_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      id={`sim-preset-${preset.id}`}
                      data-testid={`sim-preset-${preset.id}`}
                      onClick={() => applyLocalPreset(preset)}
                      className="flex w-full items-center justify-between gap-2 rounded-lg border border-line bg-paper px-3 py-2 text-left text-[11.5px] font-medium text-ink transition-colors hover:border-line-strong hover:bg-well"
                    >
                      <span className="min-w-0 leading-snug">{preset.label}</span>
                      <span className="shrink-0 rounded-full border border-line bg-card px-2 py-0.5 font-mono-tabular text-[10px] font-medium text-muted">
                        {preset.badge}
                      </span>
                    </button>
                  ))}
            </div>
          </div>

          {/* Prompt Textarea */}
          <div>
            <label htmlFor="sim-prompt-textarea" className="ledger-label">
              Prompt Payload
            </label>
            <textarea
              id="sim-prompt-textarea"
              data-testid="sim-prompt-textarea"
              aria-label="Prompt Payload"
              rows={3}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              className="ledger-input resize-y leading-relaxed"
            />
          </div>

          {/* Local Dev Token Load Override (HIDDEN when connected to live Vertex AI Gateway) */}
          {!isLiveGateway ? (
            <div className="rounded-lg border border-line bg-paper">
              <button
                type="button"
                id="sim-toggle-tokens"
                aria-expanded={showAdvancedTokens}
                onClick={() => setShowAdvancedTokens((v) => !v)}
                className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-mid hover:text-ink"
              >
                <span>
                  Simulated Token Load:{' '}
                  <strong className="font-mono-tabular text-ink">
                    {formatTokens(inputTokens)} in · {formatTokens(cachedTokens)} cached ·{' '}
                    {formatTokens(outputTokens)} out
                  </strong>
                </span>
                {showAdvancedTokens ? (
                  <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </button>
              {showAdvancedTokens ? (
                <div className="grid grid-cols-2 items-start gap-3 border-t border-line p-3">
                  <div>
                    <label htmlFor="sim-input-tokens" className="ledger-label">
                      Input Tokens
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
                    <label htmlFor="sim-cached-tokens" className="ledger-label">
                      Cached Tokens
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
                    <label htmlFor="sim-output-tokens" className="ledger-label">
                      Output Tokens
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
                    <label htmlFor="sim-thinking-tokens" className="ledger-label">
                      Thinking Tokens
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

          {/* Execute Actions */}
          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <button
              type="button"
              id="sim-send-btn"
              data-testid="sim-send-btn"
              disabled={running}
              onClick={() => void handleSendLive()}
              className="ledger-btn-primary flex-1 py-2"
            >
              {running ? (
                <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {running && !burstStep
                ? isLiveGateway
                  ? 'Invoking Vertex AI…'
                  : 'Streaming SSE…'
                : isLiveGateway
                  ? 'Send Live LLM Request'
                  : 'Send Live Request'}
            </button>
            {!isLiveGateway ? (
              <button
                type="button"
                id="sim-burst-btn"
                data-testid="sim-burst-btn"
                disabled={running}
                onClick={() => void handleSimulateBurst()}
                className="ledger-btn-secondary py-2"
              >
                <Zap className="h-3.5 w-3.5 text-status-downgraded" aria-hidden="true" />
                {burstStep ? burstStep : 'Simulate Burst ×3'}
              </button>
            ) : null}
          </div>
        </section>

        {/* LIVE 5-SCOPE BUDGET MONITOR */}
        <section className="preline-card bg-card p-5" data-testid="sim-five-scopes">
          <div className="mb-3.5 flex items-center justify-between border-b border-line pb-3">
            <div>
              <h2 className="text-[14px] font-semibold text-ink">
                Live 5-Scope Enforcement Stack
              </h2>
              <p className="text-[11.5px] text-muted">
                Strictest scope governs every request (atomic Redis micro-USD settlement)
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
                  <span className="truncate font-medium text-mid">{bar.label}</span>
                  <span className="shrink-0 font-mono-tabular text-[11.5px]">
                    <strong className="text-ink">{formatCurrency(bar.spend, 2)}</strong>
                    <span className="text-muted">
                      {' '}
                      / {bar.limit !== null ? formatCurrency(bar.limit, 0) : '∞'}
                    </span>
                    <span className="ml-1.5 font-semibold text-mid">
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

      {/* RIGHT PANEL: Preline CMS Live Vertex AI Console, Enforcement Verdicts & Trace Inspection */}
      <div className="space-y-5 xl:col-span-7">
        {/* Outcome Banner */}
        {lastOutcome ? (
          lastOutcome.budgetAction === 'BLOCK' || lastOutcome.httpStatus === 429 ? (
            <section
              data-testid="sim-block-banner"
              className="preline-card border-status-blocked-border bg-status-blocked-bg/70 p-5"
            >
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex items-start gap-3">
                  <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-status-blocked" aria-hidden="true" />
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono-tabular text-xs font-bold text-status-blocked">
                        HTTP {lastOutcome.httpStatus} TOO MANY REQUESTS
                      </span>
                      <BudgetDecisionTag
                        decision={lastOutcome.budgetAction}
                        httpStatus={lastOutcome.httpStatus}
                      />
                      {lastOutcome.triggeredScope ? (
                        <StatusTag
                          label={`Scope: ${formatScopeLabel(lastOutcome.triggeredScope)}`}
                          tone="blocked"
                          mono
                        />
                      ) : null}
                    </div>
                    <p className="mt-1.5 text-xs leading-relaxed text-ink">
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
                    <Zap className="h-3.5 w-3.5" aria-hidden="true" />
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
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            </section>
          ) : lastOutcome.wasDowngraded ? (
            <section
              data-testid="sim-downgrade-banner"
              className="preline-card border-status-downgraded-border bg-status-downgraded-bg/75 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-2.5">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-downgraded" aria-hidden="true" />
                  <div className="text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-status-downgraded">
                        X-AGY-Budget-Action: downgraded
                      </span>
                      <span className="font-mono-tabular font-semibold text-ink">
                        {lastOutcome.requestedModel} → {lastOutcome.servedModel}
                      </span>
                    </div>
                    <p className="mt-0.5 text-mid">
                      Utilization ≥90%
                      {lastOutcome.triggeredScope
                        ? ` on ${formatScopeLabel(lastOutcome.triggeredScope)}`
                        : ''}
                      . Transparently served by economy tier at{' '}
                      <strong className="font-mono-tabular text-ink">
                        {formatCurrency(lastOutcome.usage.estimatedUsd, 4)}
                      </strong>{' '}
                      ({lastOutcome.usage.costMicroUsd.toLocaleString()} µUSD).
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
                    <Activity className="h-3.5 w-3.5 text-plot" aria-hidden="true" />
                    Inspect OTel Trace
                  </button>
                ) : null}
              </div>
            </section>
          ) : lastOutcome.httpStatus >= 400 ? (
            <section
              data-testid="sim-error-banner"
              className="preline-card border-status-blocked-border bg-status-blocked-bg/65 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 text-xs">
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-status-blocked" aria-hidden="true" />
                  <div>
                    <span className="font-mono-tabular font-semibold text-status-blocked">
                      HTTP {lastOutcome.httpStatus} · {lastOutcome.servedModel}
                    </span>
                    {lastOutcome.errorMessage ? (
                      <p className="mt-0.5 text-ink">{lastOutcome.errorMessage}</p>
                    ) : null}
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
                    <Activity className="h-3.5 w-3.5 text-plot" aria-hidden="true" />
                    Inspect OTel Trace
                  </button>
                ) : null}
              </div>
            </section>
          ) : (
            <section
              data-testid="sim-allow-banner"
              className="preline-card border-status-healthy-border bg-positive-soft/65 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-positive" aria-hidden="true" />
                  <span className="font-mono-tabular font-semibold text-positive">
                    HTTP {lastOutcome.httpStatus} · ALLOW
                  </span>
                  <span className="font-mono-tabular font-medium text-ink">
                    {lastOutcome.servedModel}
                  </span>
                  <span className="text-line-strong">·</span>
                  <span className="font-mono-tabular text-mid">
                    {formatCurrency(lastOutcome.usage.estimatedUsd, 4)} (
                    {lastOutcome.usage.costMicroUsd.toLocaleString()} µUSD) ·{' '}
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
                    <Activity className="h-3.5 w-3.5 text-plot" aria-hidden="true" />
                    Inspect OTel Trace
                  </button>
                ) : null}
              </div>
            </section>
          )
        ) : null}

        {/* Live Output Console */}
        <section className="preline-card overflow-hidden bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-paper/75 px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <Sparkles className="h-4 w-4 text-plot" aria-hidden="true" />
              <h2 className="text-[13.5px] font-semibold text-ink">
                {isLiveGateway ? 'Vertex AI Gateway Response Console' : 'Live SSE Stream Console'}
              </h2>
              {running ? (
                <StatusTag
                  label={isLiveGateway ? 'CALLING VERTEX AI' : 'STREAMING SSE'}
                  tone="healthy"
                  mono
                />
              ) : lastOutcome ? (
                <>
                  <StatusTag
                    label={outcomeIsLive ? 'LIVE VERTEX AI GATEWAY' : 'LOCAL DEV'}
                    tone={outcomeIsLive ? 'healthy' : 'alert'}
                    mono
                  />
                  <BudgetDecisionTag
                    decision={lastOutcome.budgetAction}
                    httpStatus={lastOutcome.httpStatus}
                  />
                </>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              {normalizedHeaders.length > 0 ? (
                <button
                  type="button"
                  id="sim-toggle-headers"
                  aria-expanded={showHeaders}
                  onClick={() => setShowHeaders((v) => !v)}
                  className="text-xs font-medium text-mid hover:text-ink"
                >
                  {showHeaders ? 'Hide' : 'Show'} X-AGY Headers ({normalizedHeaders.length})
                </button>
              ) : null}
            </div>
          </div>

          {/* Model Armor SDP + Real Token / Cost Telemetry Strip */}
          {lastOutcome ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-card px-4 py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Shield className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                <span className="font-medium text-mid">Model Armor SDP:</span>
                <ModelArmorVerdictTag verdict={lastOutcome.modelArmorVerdict} />
                {lastOutcome.detectedFindings.map((finding) => (
                  <StatusTag key={finding} label={finding} tone="alert" mono />
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-3 font-mono-tabular text-[11px] text-muted">
                <span>In {formatTokens(lastOutcome.usage.inputTokens)}</span>
                {lastOutcome.usage.cachedInputTokens > 0 ? (
                  <span className="text-positive">
                    Cache {formatTokens(lastOutcome.usage.cachedInputTokens)}
                  </span>
                ) : null}
                <span>Out {formatTokens(lastOutcome.usage.outputTokens)}</span>
                {lastOutcome.usage.thinkingTokens > 0 ? (
                  <span>Think {formatTokens(lastOutcome.usage.thinkingTokens)}</span>
                ) : null}
                <span>{formatLatency(lastOutcome.latencyMs)}</span>
                <span className="font-semibold text-ink">
                  {formatCurrency(lastOutcome.usage.estimatedUsd, 4)} (
                  {lastOutcome.usage.costMicroUsd.toLocaleString()} µUSD)
                </span>
              </div>
            </div>
          ) : null}

          {/* Collapsible X-AGY Response Headers */}
          {showHeaders && normalizedHeaders.length > 0 ? (
            <div className="border-b border-line bg-well/45 px-4 py-3 font-mono-tabular text-[11px]">
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {normalizedHeaders.map(([k, v]) => (
                  <div key={k} className="flex items-baseline gap-2 truncate">
                    <span className="font-semibold text-mid">{k}:</span>
                    <span className="truncate text-ink">{v}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {/* Response Output Body */}
          <div
            data-testid="sim-stream-output"
            className="min-h-[220px] max-h-[360px] overflow-y-auto bg-paper p-4 font-mono-tabular text-xs leading-relaxed text-ink whitespace-pre-wrap"
          >
            {running && isLiveGateway && !liveStreamText ? (
              <span className="inline-flex items-center gap-2 text-mid">
                <RefreshCw className="h-3.5 w-3.5 animate-spin text-plot" aria-hidden="true" />
                Sending live inference request through LiteLLM Enterprise Gateway → Vertex AI…
              </span>
            ) : liveStreamText ? (
              <>
                {liveStreamText}
                {running && !isLiveGateway ? (
                  <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-plot align-middle" />
                ) : null}
              </>
            ) : lastOutcome?.errorMessage ? (
              <span className="text-status-blocked">{lastOutcome.errorMessage}</span>
            ) : (
              <span className="text-muted">
                {isLiveGateway
                  ? 'Select an engineer and Gemini 4 / Model Garden endpoint on the left, then click "Send Live LLM Request" to execute real inference through the LiteLLM Enterprise Gateway, Redis 5-scope budgets, and Google Cloud Model Armor.'
                  : 'Select an engineer and model on the left, then click "Send Live Request" or "Simulate Burst ×3" to execute local Server-Sent Events traffic through the atomic 5-scope budget engine.'}
              </span>
            )}
          </div>

          {/* Redacted Prompt Comparison when Model Armor SDP masked entities */}
          {lastOutcome?.modelArmorVerdict === 'MASKED' && lastOutcome.redactedPrompt ? (
            <div className="border-t border-status-alert-border bg-status-alert-bg/40 px-4 py-3 text-xs">
              <p className="font-semibold text-status-alert">
                Redacted Prompt Stored in CMEK SOC Audit Plane
              </p>
              <p className="mt-1 font-mono-tabular text-[11.5px] leading-relaxed text-ink">
                {lastOutcome.redactedPrompt}
              </p>
            </div>
          ) : null}
        </section>

        {/* Session Run History */}
        <section className="preline-card overflow-hidden bg-card">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <h2 className="text-[13.5px] font-semibold text-ink">
              Live Session Execution Ledger
            </h2>
            <span className="rounded-full bg-well px-2 py-0.5 font-mono-tabular text-[11px] font-medium text-muted">
              {pluralize(history.length, 'request')}
            </span>
          </div>
          {history.length === 0 ? (
            <PrelineEmptyState
              title="No requests executed in this session"
              description="Executed gateway requests appear here with served model, real settled cost, latency, and OTel trace waterfall links."
              className="py-7"
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr>
                    <th className="ledger-th">Time</th>
                    <th className="ledger-th">Model Flow</th>
                    <th className="ledger-th">Decision</th>
                    <th className="ledger-th text-right">Latency</th>
                    <th className="ledger-th text-right">Cost</th>
                    <th className="ledger-th text-right">Trace</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {history.map((item) => (
                    <tr key={item.id} className="transition-colors hover:bg-surface-hover">
                      <td className="whitespace-nowrap px-3.5 py-2.5 font-mono-tabular text-[11px] text-muted">
                        {item.timestamp}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 font-mono-tabular text-[11.5px] text-ink">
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
                      <td className="whitespace-nowrap px-3.5 py-2.5">
                        <BudgetDecisionTag
                          decision={item.outcome.budgetAction}
                          httpStatus={item.outcome.httpStatus}
                        />
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-mid">
                        {formatLatency(item.outcome.latencyMs)}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-ink">
                        {formatCurrency(item.outcome.usage.estimatedUsd, 4)}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right">
                        {item.outcome.traceId ? (
                          <button
                            type="button"
                            aria-label={`Inspect OTel trace waterfall for ${item.outcome.servedModel}`}
                            onClick={() =>
                              setTraceDrawer({
                                traceId: item.outcome.traceId,
                                spans: item.outcome.spans,
                              })
                            }
                            className="font-mono-tabular text-[11px] font-medium text-plot hover:underline"
                          >
                            Waterfall
                          </button>
                        ) : (
                          <span className="text-muted">—</span>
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
