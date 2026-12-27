/**
 * Typed HTTP client for Coding Agent Evaluations & Model Comparison (`/api/v1/evals/*`).
 * All requests run live against the Control Plane API with zero mocked results.
 */

import type {
  CreateEvalCaseInput,
  CreateEvalRunInput,
  CreateEvalSuiteInput,
  DraftEvalTaskInput,
  EvalLogCandidate,
  EvalOverviewResponse,
  EvalRun,
  EvalRunDetail,
  EvalRunStatus,
  EvalSuite,
  ModelCatalogEntry,
  UpdateEvalSuiteInput,
  ValidateEvalTaskInput,
  ValidateEvalTaskResult,
} from '@agy/shared';
import { requestJson, toQueryString } from './client';

/** Extended overview payload returned by `GET /api/v1/evals/overview`. */
export interface EvalOverviewApiResponse extends EvalOverviewResponse {
  gatewayReady?: boolean;
  socReplayAvailable?: boolean;
  starterKitCases?: CreateEvalCaseInput[];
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

export interface EvalStepRunResponse {
  done: boolean;
  hasMore: boolean;
  run: EvalRun;
  detail: EvalRunDetail | null;
  steppedTrials?: number;
  judgedCases?: number;
  budgetExhausted?: boolean;
  message?: string | null;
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

export async function listEvalSuites(signal?: AbortSignal): Promise<EvalSuite[]> {
  const raw = await requestJson<unknown>('/api/v1/evals/suites', { signal });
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

export async function deleteEvalSuite(suiteId: string): Promise<{ deleted: boolean }> {
  const raw = await requestJson<unknown>(`/api/v1/evals/suites/${encodeURIComponent(suiteId)}`, {
    method: 'DELETE',
  });
  const rec = asRecord(raw);
  return { deleted: rec ? rec.deleted !== false : true };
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

export async function createEvalRun(input: CreateEvalRunInput): Promise<EvalRunDetail> {
  const payload = {
    ...input,
    targetModelIds: input.targetModels,
    confirmExternalEgress: input.acknowledgeExternalEgress,
  };
  const raw = await requestJson<unknown>('/api/v1/evals/runs', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return unwrapRunDetail(raw);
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

/**
 * Advances an evaluation run by 1–2 trials or a judging batch inside a bounded HTTP step.
 * Safe under serverless idle throttling and resumes cleanly on reconnect.
 */
export async function stepEvalRun(
  runId: string,
  input?: { maxTrialsPerStep?: number; maxTrials?: number; softDeadlineMs?: number },
  signal?: AbortSignal,
): Promise<EvalStepRunResponse> {
  const maxTrialsPerStep = input?.maxTrialsPerStep ?? input?.maxTrials;
  const body: Record<string, number> = {};
  if (maxTrialsPerStep !== undefined) body.maxTrialsPerStep = maxTrialsPerStep;
  if (input?.softDeadlineMs !== undefined) body.softDeadlineMs = input.softDeadlineMs;

  const raw = await requestJson<unknown>(`/api/v1/evals/runs/${encodeURIComponent(runId)}/step`, {
    method: 'POST',
    body: JSON.stringify(body),
    signal,
  });
  const rec = asRecord(raw);
  const detailCandidate =
    rec && asRecord(rec.detail)
      ? (rec.detail as EvalRunDetail)
      : rec && asRecord(rec.run) && Array.isArray((rec.run as Record<string, unknown>).trials)
        ? (rec.run as EvalRunDetail)
        : rec && Array.isArray(rec.trials)
          ? (rec as unknown as EvalRunDetail)
          : null;
  const runCandidate: EvalRun =
    detailCandidate ?? (rec && asRecord(rec.run) ? (rec.run as EvalRun) : (raw as EvalRun));
  const hasMore =
    typeof rec?.hasMore === 'boolean'
      ? rec.hasMore
      : typeof rec?.done === 'boolean'
        ? !rec.done
        : isEvalRunActive(runCandidate.status);

  return {
    done: !hasMore,
    hasMore,
    run: runCandidate,
    detail: detailCandidate,
    steppedTrials: typeof rec?.steppedTrials === 'number' ? rec.steppedTrials : undefined,
    judgedCases: typeof rec?.judgedCases === 'number' ? rec.judgedCases : undefined,
    budgetExhausted: typeof rec?.budgetExhausted === 'boolean' ? rec.budgetExhausted : undefined,
    message: typeof rec?.message === 'string' ? rec.message : null,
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
