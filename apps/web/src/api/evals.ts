/**
 * Typed HTTP client for model evaluations (`/api/v1/evals/*`).
 */

import type {
  CreateEvalCaseInput,
  CreateEvalRunInput,
  CreateEvalSuiteInput,
  DraftEvalTaskInput,
  EvalCase,
  EvalLogCandidate,
  EvalOverviewResponse,
  EvalRun,
  EvalRunDetail,
  EvalRunStatus,
  EvalSuite,
  EvalTrial,
  ModelCatalogEntry,
  UpdateEvalSuiteInput,
  ValidateEvalTaskInput,
  ValidateEvalTaskResult,
} from '@agy/shared';
import { ApiError, requestJson, toQueryString } from './client';

/** Optional metadata present on cases when full files are omitted from lightweight responses. */
export interface LightweightEvalCaseFields {
  workspaceFileCount?: number;
  hasTestCode?: boolean;
  filesOmitted?: boolean;
}

/** Single evaluation attempt payload fetched on demand via `GET /api/v1/evals/runs/:runId/trials/:trialId`. */
export type EvalTrialDetail = EvalTrial & {
  case?: EvalCase | null;
};

/** Full redacted starter task set returned by `GET /api/v1/evals/starter-tasks`. */
export interface EvalStarterTasksResponse {
  starterSuiteName: string;
  starterKitCaseCount: number;
  starterKitCases: CreateEvalCaseInput[];
}

/** One enclosing budget scope evaluated by `GET /api/v1/evals/preflight`. */
export interface EvalBudgetPreflightScope {
  scope: 'team_monthly' | 'bu_monthly' | 'org_monthly';
  scopeType: 'team' | 'bu' | 'org';
  scopeId?: string;
  scopeName: string;
  spentUsd?: number;
  effectiveLimitUsd?: number;
  uncapped?: boolean;
  utilizationPct: number;
  projectedSpendUsd?: number;
  projectedUtilizationPct?: number;
  downgradePct?: number;
  hardStopPct?: number;
  autoDowngradeEnabled?: boolean;
  enforcementMode?: 'enforce' | 'shadow';
  status?: string;
  blocking: boolean;
  blocked?: boolean;
  reason: string | null;
}

/** Warning or blocking notice emitted by `GET /api/v1/evals/preflight` or `GET /api/v1/evals/overview`. */
export interface EvalBudgetPreflightWarning {
  scope: EvalBudgetPreflightScope['scope'];
  scopeType: EvalBudgetPreflightScope['scopeType'];
  scopeId?: string;
  scopeName: string;
  severity: 'blocking' | 'warning';
  utilizationPct: number;
  projectedUtilizationPct?: number;
  message: string;
}

/** Response payload returned by `GET /api/v1/evals/preflight`. */
export interface EvalPreflightResponse {
  ok: boolean;
  blocked: boolean;
  scopes: EvalBudgetPreflightScope[];
  blockingScopes: EvalBudgetPreflightScope[];
  warnings: EvalBudgetPreflightWarning[];
  message: string | null;
  autoDowngradeEnabled?: boolean;
  gatewayReady: boolean;
  runnerConfigured: boolean;
  checkedAdditionalSpendUsd: number;
}

/** Response payload returned by `POST /api/v1/evals/suites/:suiteId/restore`. */
export interface RestoreEvalSuiteResponse {
  restored: boolean;
  suiteId: string;
  suite: EvalSuite;
}

/** Optional server-computed outcome counts attached to run detail responses. */
export interface EvalRunDetailCounts {
  solvedCount?: number;
  failedCount?: number;
  budgetCappedCount?: number;
  errorCount?: number;
  skippedCount?: number;
}

/** Extended overview payload returned by `GET /api/v1/evals/overview`. */
export interface EvalOverviewApiResponse extends EvalOverviewResponse {
  gatewayReady?: boolean;
  socReplayAvailable?: boolean;
  budgetBlocked?: boolean;
  budgetWarnings?: EvalBudgetPreflightWarning[];
  starterSuiteName?: string;
  starterKitCases?: Array<CreateEvalCaseInput & LightweightEvalCaseFields>;
  activeModels?: ModelCatalogEntry[];
  defaultJudgeModelId?: string | null;
}

export interface EvalLogCandidatesQuery {
  source?: 'logs_telemetry' | 'logs_soc';
  range?: '7d' | '30d';
  workflow?: string;
  language?: string;
  modelId?: string;
  onlyErrors?: boolean;
  limit?: number;
}

export interface EvalLogCandidatesResponse {
  source: 'logs_telemetry' | 'logs_soc';
  candidates: EvalLogCandidate[];
  total: number;
  socEnabled?: boolean;
}

export interface DraftEvalTaskResponse {
  case: CreateEvalCaseInput;
  validation?: ValidateEvalTaskResult | null;
  modelId?: string | null;
  costUsd?: number;
  warnings?: string[];
}

export function isEvalRunActive(status: EvalRunStatus | null | undefined): boolean {
  return status === 'queued' || status === 'running' || status === 'judging';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function unwrapSuite(data: unknown): EvalSuite {
  const rec = asRecord(data);
  if (rec && asRecord(rec.suite)) return rec.suite as EvalSuite;
  return data as EvalSuite;
}

function unwrapSuites(data: unknown): EvalSuite[] {
  if (Array.isArray(data)) return data as EvalSuite[];
  const rec = asRecord(data);
  if (rec) {
    if (Array.isArray(rec.suites)) return rec.suites as EvalSuite[];
    if (Array.isArray(rec.items)) return rec.items as EvalSuite[];
  }
  return [];
}

function unwrapRuns(data: unknown): EvalRun[] {
  if (Array.isArray(data)) return data as EvalRun[];
  const rec = asRecord(data);
  if (rec) {
    if (Array.isArray(rec.runs)) return rec.runs as EvalRun[];
    if (Array.isArray(rec.items)) return rec.items as EvalRun[];
  }
  return [];
}

function unwrapRunDetail(data: unknown): EvalRunDetail {
  const rec = asRecord(data);
  if (rec && asRecord(rec.detail)) return rec.detail as EvalRunDetail;
  if (rec && asRecord(rec.run) && Array.isArray((rec.run as Record<string, unknown>).trials)) {
    return rec.run as EvalRunDetail;
  }
  return data as EvalRunDetail;
}

/** Loads overview status, org eval spend defaults, starter kit, saved suites, recent runs, and latest run detail. */
export async function getEvalOverview(signal?: AbortSignal): Promise<EvalOverviewApiResponse> {
  return requestJson<EvalOverviewApiResponse>('/api/v1/evals/overview', { signal });
}

/** Checks enclosing team, unit, and organization budgets before starting or resuming a run. */
export async function fetchEvalPreflight(
  params?: { maxBudgetUsd?: number; runId?: string },
  signal?: AbortSignal,
): Promise<EvalPreflightResponse> {
  const qs = toQueryString({
    maxBudgetUsd: params?.maxBudgetUsd,
    runId: params?.runId,
  });
  return requestJson<EvalPreflightResponse>(`/api/v1/evals/preflight${qs}`, { signal });
}

/** Loads the full redacted starter task set (including workspace files) on demand. */
export async function getEvalStarterTasks(signal?: AbortSignal): Promise<EvalStarterTasksResponse> {
  return requestJson<EvalStarterTasksResponse>('/api/v1/evals/starter-tasks', { signal });
}

/** Loads real developer log candidates (telemetry profiles or audited redacted SOC prompts). */
export async function getEvalLogCandidates(
  query: EvalLogCandidatesQuery = {},
  options?: { accessReason?: string; signal?: AbortSignal },
): Promise<EvalLogCandidatesResponse> {
  const source = query.source ?? 'logs_telemetry';
  const qs = toQueryString({
    source,
    range: query.range ?? '7d',
    workflow: query.workflow,
    language: query.language,
    modelId: query.modelId,
    highErrorOnly: query.onlyErrors ? 'true' : undefined,
    limit: query.limit,
  });
  const headers: Record<string, string> = {};
  if (options?.accessReason?.trim()) {
    headers['X-AGY-Access-Reason'] = options.accessReason.trim();
  }
  const raw = await requestJson<unknown>(`/api/v1/evals/log-candidates${qs}`, {
    signal: options?.signal,
    headers,
  });
  if (Array.isArray(raw)) {
    return {
      source,
      candidates: raw as EvalLogCandidate[],
      total: raw.length,
    };
  }
  const rec = asRecord(raw);
  const candidates = Array.isArray(rec?.candidates)
    ? (rec.candidates as EvalLogCandidate[])
    : Array.isArray(rec?.items)
      ? (rec.items as EvalLogCandidate[])
      : [];
  const rawSource = typeof rec?.source === 'string' ? rec.source : source;
  const normalizedSource: 'logs_telemetry' | 'logs_soc' =
    rawSource === 'soc' || rawSource === 'logs_soc' ? 'logs_soc' : 'logs_telemetry';
  return {
    source: normalizedSource,
    candidates,
    total: typeof rec?.total === 'number' ? rec.total : candidates.length,
    socEnabled: typeof rec?.socEnabled === 'boolean' ? rec.socEnabled : undefined,
  };
}

/** Uses the Expert Coding Agent to draft a coding task (from scratch or from a telemetry profile). */
export async function draftEvalTask(
  input: DraftEvalTaskInput,
  signal?: AbortSignal,
): Promise<DraftEvalTaskResponse> {
  const payload = {
    ...input,
    goalPrompt: input.goal,
    judgeModelId: input.modelId,
  };
  const raw = await requestJson<unknown>('/api/v1/evals/draft-task', {
    method: 'POST',
    body: JSON.stringify(payload),
    signal,
  });
  const rec = asRecord(raw);
  const draftedCase =
    (rec && asRecord(rec.draftCase) ? (rec.draftCase as CreateEvalCaseInput) : null) ??
    (rec && asRecord(rec.case) ? (rec.case as CreateEvalCaseInput) : null) ??
    (rec && asRecord(rec.draft) ? (rec.draft as CreateEvalCaseInput) : null) ??
    (raw as CreateEvalCaseInput);
  return {
    case: draftedCase,
    validation:
      rec && asRecord(rec.validation) ? (rec.validation as ValidateEvalTaskResult) : null,
    modelId: typeof rec?.modelId === 'string' ? rec.modelId : null,
    costUsd: typeof rec?.costUsd === 'number' ? rec.costUsd : undefined,
    warnings: Array.isArray(rec?.warnings) ? (rec.warnings as string[]) : undefined,
  };
}

/** Runs the $0 deterministic compiler, import/path audit, and isolated unit test harness check. */
export async function validateEvalTask(
  input: ValidateEvalTaskInput,
  signal?: AbortSignal,
): Promise<ValidateEvalTaskResult> {
  const raw = await requestJson<unknown>('/api/v1/evals/validate-task', {
    method: 'POST',
    body: JSON.stringify(input),
    signal,
  });
  const rec = asRecord(raw);
  if (rec && asRecord(rec.result)) {
    return rec.result as ValidateEvalTaskResult;
  }
  return raw as ValidateEvalTaskResult;
}

export async function listEvalSuites(
  options?: AbortSignal | { includeArchived?: boolean; signal?: AbortSignal },
): Promise<EvalSuite[]> {
  if (typeof AbortSignal !== 'undefined' && options instanceof AbortSignal) {
    const raw = await requestJson<unknown>('/api/v1/evals/suites', { signal: options });
    return unwrapSuites(raw);
  }
  const opts = options as { includeArchived?: boolean; signal?: AbortSignal } | undefined;
  const qs = opts?.includeArchived ? toQueryString({ includeArchived: '1' }) : '';
  const raw = await requestJson<unknown>(`/api/v1/evals/suites${qs}`, { signal: opts?.signal });
  return unwrapSuites(raw);
}

export async function getEvalSuite(suiteId: string, signal?: AbortSignal): Promise<EvalSuite> {
  const raw = await requestJson<unknown>(`/api/v1/evals/suites/${encodeURIComponent(suiteId)}`, {
    signal,
  });
  return unwrapSuite(raw);
}

export async function createEvalSuite(
  input: CreateEvalSuiteInput,
  options?: { accessReason?: string },
): Promise<EvalSuite> {
  const headers: Record<string, string> = {};
  if (options?.accessReason?.trim()) {
    headers['X-AGY-Access-Reason'] = options.accessReason.trim();
  }
  const raw = await requestJson<unknown>('/api/v1/evals/suites', {
    method: 'POST',
    body: JSON.stringify(input),
    headers,
  });
  return unwrapSuite(raw);
}

export async function updateEvalSuite(
  suiteId: string,
  input: UpdateEvalSuiteInput,
): Promise<EvalSuite> {
  const raw = await requestJson<unknown>(`/api/v1/evals/suites/${encodeURIComponent(suiteId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
  return unwrapSuite(raw);
}

export async function deleteEvalSuite(
  suiteId: string,
): Promise<{ deleted: boolean; archived?: boolean; suiteId?: string; archivedAt?: string | null }> {
  const raw = await requestJson<unknown>(`/api/v1/evals/suites/${encodeURIComponent(suiteId)}`, {
    method: 'DELETE',
  });
  const rec = asRecord(raw);
  const archived = typeof rec?.archived === 'boolean' ? rec.archived : undefined;
  return {
    deleted: archived !== undefined ? rec?.deleted === true : rec ? rec.deleted !== false : true,
    archived,
    suiteId: typeof rec?.suiteId === 'string' ? rec.suiteId : undefined,
    archivedAt:
      typeof rec?.archivedAt === 'string' || rec?.archivedAt === null
        ? (rec.archivedAt as string | null)
        : undefined,
  };
}

/** Restores a previously archived evaluation task set. */
export async function restoreEvalSuite(suiteId: string): Promise<RestoreEvalSuiteResponse> {
  const raw = await requestJson<unknown>(
    `/api/v1/evals/suites/${encodeURIComponent(suiteId)}/restore`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  );
  const rec = asRecord(raw);
  const suite = unwrapSuite(raw);
  return {
    restored: rec ? rec.restored !== false : true,
    suiteId: typeof rec?.suiteId === 'string' ? rec.suiteId : (suite?.suiteId ?? suiteId),
    suite,
  };
}

export async function listEvalRuns(
  params?: { suiteId?: string; status?: string; limit?: number },
  signal?: AbortSignal,
): Promise<EvalRun[]> {
  const qs = toQueryString({
    suiteId: params?.suiteId,
    status: params?.status,
    limit: params?.limit,
  });
  const raw = await requestJson<unknown>(`/api/v1/evals/runs${qs}`, { signal });
  return unwrapRuns(raw);
}

/** Creates the run and starts the test runner. The run goes on without the browser. */
export async function createEvalRun(
  input: CreateEvalRunInput & { allowPartial?: boolean },
): Promise<EvalRunDetail> {
  const raw = await requestJson<unknown>('/api/v1/evals/runs', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return unwrapRunDetail(raw);
}

/** Returns the formula-safe CSV export URL for all attempts in an evaluation run. */
export function getEvalRunExportCsvUrl(runId: string): string {
  return `/api/v1/evals/runs/${encodeURIComponent(runId)}/export.csv`;
}

export async function getEvalRunDetail(
  runId: string,
  signal?: AbortSignal,
): Promise<EvalRunDetail> {
  const raw = await requestJson<unknown>(`/api/v1/evals/runs/${encodeURIComponent(runId)}`, {
    signal,
  });
  return unwrapRunDetail(raw);
}

/** Loads the full redacted diff, output text, turns, and task files for a single evaluation attempt on demand. */
export async function fetchEvalTrialDetail(
  runId: string,
  trialId: string,
  options?: { includeTurns?: boolean; signal?: AbortSignal },
): Promise<EvalTrialDetail> {
  const qs = toQueryString({
    includeTurns: options?.includeTurns === undefined ? undefined : options.includeTurns ? '1' : '0',
  });
  const raw = await requestJson<unknown>(
    `/api/v1/evals/runs/${encodeURIComponent(runId)}/trials/${encodeURIComponent(trialId)}${qs}`,
    { signal: options?.signal },
  );
  const rec = asRecord(raw);
  const trial = rec && asRecord(rec.trial) ? (rec.trial as EvalTrialDetail) : (raw as EvalTrialDetail);
  return {
    ...trial,
    payloadLoaded: trial.payloadLoaded ?? true,
    diffOmitted: trial.diffOmitted ?? false,
  };
}

/** True when a case came from a lightweight response whose workspace files or test code were stripped. */
export function caseFilesOmitted(
  evalCase:
    | (LightweightEvalCaseFields & {
        workspaceFiles?: readonly unknown[];
        testCode?: string | null;
      })
    | null
    | undefined,
): boolean {
  if (!evalCase) return false;
  if (evalCase.filesOmitted === true) return true;
  if ((evalCase.workspaceFileCount ?? 0) > 0 && (evalCase.workspaceFiles?.length ?? 0) === 0) {
    return true;
  }
  if (evalCase.hasTestCode === true && !evalCase.testCode) return true;
  return false;
}

/** True when a suite does not yet hold full cases and should be fetched via `getEvalSuite`. */
export function suiteNeedsFullCases(suite: EvalSuite | null | undefined): boolean {
  if (!suite?.cases) return true;
  return suite.cases.some((c) => caseFilesOmitted(c as EvalCase & LightweightEvalCaseFields));
}

function isTerminalTrialStatus(status: EvalTrial['status']): boolean {
  return status === 'passed' || status === 'failed' || status === 'error' || status === 'budget_capped';
}

/**
 * True when a finished attempt is missing its full diff/output/turns payload and should be fetched
 * on demand via `fetchEvalTrialDetail`. Legacy or preloaded trials without `payloadLoaded`/`diffOmitted`
 * flags return `false` so they render immediately without fetching.
 */
export function isTrialPayloadMissing(trial: EvalTrial | null | undefined): boolean {
  if (!trial || !isTerminalTrialStatus(trial.status)) return false;
  if (trial.payloadLoaded === true) return false;
  if (trial.payloadLoaded === false) return true;
  if (trial.diffOmitted === true) return true;
  if (trial.hasDiff === true && !trial.finalDiff) return true;
  return false;
}

/** Applies a freshly fetched attempt detail onto an existing trial row while keeping any saved explanation. */
export function applyLoadedEvalTrial(base: EvalTrial, loaded: EvalTrialDetail): EvalTrial {
  const { case: _loadedCase, ...trialFields } = loaded;
  return {
    ...base,
    ...trialFields,
    explanation: base.explanation ?? trialFields.explanation ?? null,
    hasDiff: trialFields.hasDiff ?? Boolean(trialFields.finalDiff),
    hasFiles: trialFields.hasFiles ?? base.hasFiles,
    diffOmitted: false,
    payloadLoaded: true,
  };
}

/** Reuses a previously cached payload on a refreshed lightweight trial when execution metrics still match. */
export function mergeCachedEvalTrialPayload(base: EvalTrial, cached: EvalTrialDetail): EvalTrial {
  if (!isTrialPayloadMissing(base)) return base;
  if (!isTerminalTrialStatus(cached.status)) return base;
  if (base.runId !== cached.runId || base.trialId !== cached.trialId) return base;
  if (base.latencyMs !== cached.latencyMs || base.outputTokens !== cached.outputTokens) return base;
  return {
    ...base,
    finalDiff: cached.finalDiff,
    finalOutputText: cached.finalOutputText,
    ...(cached.turns !== undefined ? { turns: cached.turns } : {}),
    explanation: base.explanation ?? cached.explanation ?? null,
    hasDiff: cached.hasDiff ?? Boolean(cached.finalDiff),
    hasFiles: cached.hasFiles ?? base.hasFiles,
    diffOmitted: false,
    payloadLoaded: true,
  };
}

export interface TrialDetailCache {
  peek: (runId: string, trialId: string) => EvalTrialDetail | null;
  load: (runId: string, trialId: string) => Promise<EvalTrialDetail>;
  patchExplanation: (runId: string, trialId: string, explanation: string) => void;
  applyToRun: (detail: EvalRunDetail, loaded?: EvalTrialDetail) => EvalRunDetail;
}

/** Bounded LRU cache with in-flight deduplication for on-demand attempt detail fetches. */
export function createTrialDetailCache(
  fetcher: (runId: string, trialId: string) => Promise<EvalTrialDetail> = fetchEvalTrialDetail,
  maxEntries = 200,
): TrialDetailCache {
  const entries = new Map<string, EvalTrialDetail>();
  const inFlight = new Map<string, Promise<EvalTrialDetail>>();
  const keyOf = (runId: string, trialId: string) => `${runId}:${trialId}`;

  const remember = (key: string, value: EvalTrialDetail) => {
    entries.delete(key);
    entries.set(key, value);
    if (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
  };

  return {
    peek(runId, trialId) {
      return entries.get(keyOf(runId, trialId)) ?? null;
    },
    async load(runId, trialId) {
      const key = keyOf(runId, trialId);
      const cached = entries.get(key);
      if (cached) {
        remember(key, cached);
        return cached;
      }
      const pending = inFlight.get(key);
      if (pending) return pending;
      const promise = fetcher(runId, trialId)
        .then((detail) => {
          const normalized: EvalTrialDetail = {
            ...detail,
            payloadLoaded: true,
            diffOmitted: false,
          };
          remember(key, normalized);
          return normalized;
        })
        .finally(() => {
          inFlight.delete(key);
        });
      inFlight.set(key, promise);
      return promise;
    },
    patchExplanation(runId, trialId, explanation) {
      const key = keyOf(runId, trialId);
      const cached = entries.get(key);
      if (cached) remember(key, { ...cached, explanation });
    },
    applyToRun(detail, loaded) {
      let trialsChanged = false;
      const trials = detail.trials.map((trial) => {
        if (loaded && loaded.runId === detail.runId && loaded.trialId === trial.trialId) {
          trialsChanged = true;
          return applyLoadedEvalTrial(trial, loaded);
        }
        const cached = entries.get(keyOf(detail.runId, trial.trialId));
        if (!cached) return trial;
        const merged = mergeCachedEvalTrialPayload(trial, cached);
        if (merged !== trial) trialsChanged = true;
        return merged;
      });

      let casesChanged = false;
      let cases = detail.cases;
      if (loaded?.case && loaded.runId === detail.runId) {
        const loadedCase = loaded.case;
        cases = detail.cases.map((c) => {
          if (c.caseId === loadedCase.caseId) {
            casesChanged = true;
            return loadedCase;
          }
          return c;
        });
      }

      if (!trialsChanged && !casesChanged) return detail;
      return { ...detail, trials, cases };
    },
  };
}

export async function cancelEvalRun(runId: string, reason?: string): Promise<EvalRun> {
  const raw = await requestJson<unknown>(`/api/v1/evals/runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
    body: JSON.stringify(reason ? { reason } : {}),
  });
  const rec = asRecord(raw);
  if (rec && asRecord(rec.run)) return rec.run as EvalRun;
  return raw as EvalRun;
}

/** Starts the test runner again for a run that still has attempts left, optionally raising its spend cap. */
export async function resumeEvalRun(runId: string, maxBudgetUsd?: number): Promise<EvalRun> {
  const payload =
    maxBudgetUsd !== undefined && Number.isFinite(maxBudgetUsd) ? { maxBudgetUsd } : {};
  const raw = await requestJson<unknown>(`/api/v1/evals/runs/${encodeURIComponent(runId)}/resume`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  const rec = asRecord(raw);
  return (rec && asRecord(rec.run) ? rec.run : raw) as EvalRun;
}

/** Runs today's tests on the saved answers of a run. No model is called, so it costs nothing. */
export async function recheckEvalRun(runId: string): Promise<void> {
  await requestJson<unknown>(`/api/v1/evals/runs/${encodeURIComponent(runId)}/recheck`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

/** Asks a model why an attempt failed. The answer is saved on the attempt. */
export async function explainEvalTrial(trialId: string): Promise<string> {
  const raw = await requestJson<unknown>(
    `/api/v1/evals/trials/${encodeURIComponent(trialId)}/explain`,
    { method: 'POST', body: JSON.stringify({}) },
  );
  const rec = asRecord(raw);
  const text = rec?.explanation ?? asRecord(rec?.trial)?.explanation;
  if (typeof text !== 'string' || !text.trim()) throw new Error('No explanation came back.');
  return text.trim();
}

/** The run that was saved although its runner did not start, or null when the error is about something else. */
export async function findFailedStart(err: unknown, suiteId: string): Promise<EvalRunDetail | null> {
  if (!(err instanceof ApiError) || err.code !== 'EVAL_RUNNER_START_FAILED') return null;
  try {
    const [newest] = await listEvalRuns({ suiteId, limit: 1 });
    return newest?.status === 'failed' ? await getEvalRunDetail(newest.runId) : null;
  } catch {
    return null;
  }
}
