import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  describeSecurityFinding,
  isModelVisibleToUser,
  pickCheapestEconomyModel,
} from '@agy/shared';
import type {
  BusinessUnitNode,
  GatewaySimulateResult,
  ModelCatalogEntry,
  OrgNode,
  TeamNode,
  UserNode,
} from '@agy/shared';
import {
  getModels,
  getPaginatedUsers,
  simulateGatewayRequest,
  streamGatewayRequest,
  type LiveGatewayStreamOutcome,
} from '../../../api/client';
import { useRoute } from '../../../router';
import { useSession } from '../../../session';
import { formatDisplayCurrency } from '../../../utils/format';
import { useToast } from '../../ToastProvider';
import { TEST_PRESETS, type PromptPreset } from './presets';

export interface TestPerson {
  user: UserNode;
  team: TeamNode;
  bu: BusinessUnitNode;
  org: OrgNode;
}

export type TestOutcome = LiveGatewayStreamOutcome | GatewaySimulateResult;

export interface SessionRunItem {
  id: string;
  timestamp: string;
  userName: string;
  outcome: TestOutcome;
}

export function modelDisplayName(models: readonly ModelCatalogEntry[], modelId: string): string {
  return models.find((m) => m.modelId === modelId)?.displayName ?? modelId;
}

/** Everything behind "Test a model": who, which model, the request, and what came back. */
export function useModelTest() {
  const { route, setParams } = useRoute();
  const { capabilities, email, role, teamId: sessionTeamId, tree, reloadTree } = useSession();
  const { pushToast } = useToast();

  const isLiveGateway = capabilities.liveGatewayConnected === true;
  const queryModelId = route.params.item?.trim() || route.params.q?.trim() || '';
  const initialPreset =
    role === 'security_auditor'
      ? (TEST_PRESETS.find((p) => p.id === 'prompt-protection') ?? TEST_PRESETS[0])
      : TEST_PRESETS[0];

  const [catalogModels, setCatalogModels] = useState<ModelCatalogEntry[]>([]);
  const [selfUser, setSelfUser] = useState<UserNode | null>(null);
  const [selectedUser, setSelectedUser] = useState<UserNode | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedModelId, setSelectedModelId] = useState(queryModelId);
  const [prompt, setPrompt] = useState(initialPreset.prompt);
  const [inputTokens, setInputTokens] = useState(initialPreset.inputTokens);
  const [cachedTokens, setCachedTokens] = useState(initialPreset.cachedTokens);
  const [outputTokens, setOutputTokens] = useState(initialPreset.outputTokens);
  const [thinkingTokens, setThinkingTokens] = useState(initialPreset.thinkingTokens);

  const [running, setRunning] = useState(false);
  const [burstStep, setBurstStep] = useState<string | null>(null);
  const [liveStreamText, setLiveStreamText] = useState('');
  const [liveHeaders, setLiveHeaders] = useState<Record<string, string>>({});
  const [lastOutcome, setLastOutcome] = useState<TestOutcome | null>(null);
  const [history, setHistory] = useState<SessionRunItem[]>([]);

  const abortRef = useRef<AbortController | null>(null);
  const selectedUserRef = useRef<UserNode | null>(null);
  selectedUserRef.current = selectedUser;
  const selfUserRef = useRef<UserNode | null>(null);
  selfUserRef.current = selfUser;

  // Read when the lists arrive. Choosing another model must not load them again.
  const queryModelRef = useRef(queryModelId);
  queryModelRef.current = queryModelId;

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

      const sortedCatalog = [...modelsList].sort((a, b) => {
        if (a.provider === 'google' && b.provider !== 'google') return -1;
        if (a.provider !== 'google' && b.provider === 'google') return 1;
        return a.displayName.localeCompare(b.displayName);
      });
      setCatalogModels(sortedCatalog);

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

      const effectiveUser =
        selectedUserRef.current ??
        foundSelf ??
        resolvedUsers.find((u) => u.userStatus === 'active') ??
        resolvedUsers[0] ??
        null;
      if (!selectedUserRef.current) {
        setSelectedUser(effectiveUser);
      }

      const effectiveTeamId =
        role === 'team_manager'
          ? sessionTeamId
          : (effectiveUser?.teamId ?? sessionTeamId);
      const availableModels = sortedCatalog.filter((item) =>
        isModelVisibleToUser(item, { teamId: effectiveTeamId, allowPilot: true }),
      );

      setSelectedModelId((prev) => {
        if (queryModelRef.current && availableModels.some((item) => item.modelId === queryModelRef.current)) {
          return queryModelRef.current;
        }
        if (availableModels.some((item) => item.modelId === prev)) return prev;
        return (
          pickCheapestEconomyModel(availableModels)?.modelId ??
          availableModels[0]?.modelId ??
          ''
        );
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Please try again.');
    } finally {
      setLoading(false);
    }
  }, [email, role, sessionTeamId]);

  const effectiveTeamId =
    role === 'team_manager'
      ? sessionTeamId
      : (selectedUser?.teamId ?? sessionTeamId);

  const models = useMemo(
    () =>
      catalogModels.filter((item) =>
        isModelVisibleToUser(item, { teamId: effectiveTeamId, allowPilot: true }),
      ),
    [catalogModels, effectiveTeamId],
  );

  useEffect(() => {
    if (models.length === 0) return;
    if (!models.some((m) => m.modelId === selectedModelId)) {
      const next = pickCheapestEconomyModel(models)?.modelId ?? models[0]?.modelId ?? '';
      if (next) setSelectedModelId(next);
    }
  }, [models, selectedModelId]);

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

  const currentCtx = useMemo<TestPerson | null>(() => {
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
    return null;
  }, [tree, selectedUser]);

  function applyPreset(preset: PromptPreset) {
    setPrompt(preset.prompt);
    setInputTokens(preset.inputTokens);
    setCachedTokens(preset.cachedTokens);
    setOutputTokens(preset.outputTokens);
    setThinkingTokens(preset.thinkingTokens);
    if (preset.recommendedTier && models.length > 0) {
      const target =
        preset.recommendedTier === 'economy'
          ? (pickCheapestEconomyModel(models) ?? models[0])
          : (models.find((m) => m.tier === 'pro' || m.tier === 'frontier') ?? models[0]);
      if (target) {
        setSelectedModelId(target.modelId);
        setParams({ item: target.modelId, q: undefined });
      }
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
          title: 'Request blocked at budget cap',
          description: 'Grant a budget top-up to continue.',
        });
      } else if (outcome.wasDowngraded) {
        pushToast({
          variant: 'warning',
          title: `Downgraded to ${modelDisplayName(models, outcome.servedModel)}`,
          description: `Routed to fallback model for ${formatDisplayCurrency(outcome.usage.estimatedUsd, { decimals: 4 })}.`,
        });
      } else if (outcome.modelArmorVerdict === 'MASKED') {
        pushToast({
          variant: 'info',
          title: 'Sensitive data masked before sending',
          description:
            outcome.detectedFindings.length > 0
              ? `Masked: ${outcome.detectedFindings.map((f) => describeSecurityFinding(f).shortLabel).join(', ')}`
              : 'Sensitive entities were redacted before reaching the model.',
        });
      } else if (outcome.httpStatus >= 400) {
        pushToast({
          variant: 'error',
          title: `Model returned error (${outcome.httpStatus})`,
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
        title: '3x burst completed',
        description: 'Budget utilization and session history have been updated.',
      });
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        pushToast({
          variant: 'error',
          title: 'Stopped early',
          description: err instanceof Error ? err.message : 'Please try again.',
        });
      }
    } finally {
      setBurstStep(null);
      setRunning(false);
    }
  }

  const selectModel = (modelId: string) => {
    setSelectedModelId(modelId);
    setParams({ item: modelId, q: undefined });
  };
  const isSelf = currentCtx
    ? selfUser
      ? currentCtx.user.userId === selfUser.userId
      : Boolean(email) && currentCtx.user.email.toLowerCase() === email?.trim().toLowerCase()
    : false;

  return {
    isLiveGateway,
    loading,
    error,
    reload: loadInitial,
    models,
    tree,
    person: currentCtx,
    isSelf,
    canReturnToSelf: Boolean(selfUser),
    testAsMyself: () => setSelectedUser(selfUser),
    selectPerson: setSelectedUser,
    isOther: Boolean(currentCtx && (selfUser || email) && !isSelf),
    model: models.find((m) => m.modelId === selectedModelId) ?? null,
    selectedModelId,
    selectModel,
    prompt,
    setPrompt,
    tokens: { input: inputTokens, cached: cachedTokens, output: outputTokens, thinking: thinkingTokens },
    setTokens: { input: setInputTokens, cached: setCachedTokens, output: setOutputTokens, thinking: setThinkingTokens },
    applyPreset,
    running,
    burstStep,
    send: handleSend,
    sendThree: handleRunBurst,
    answer: liveStreamText,
    headers: liveHeaders,
    outcome: lastOutcome,
    history,
    refreshPerson: refreshSelectedUserAndTree,
  };
}

export type ModelTestState = ReturnType<typeof useModelTest>;
