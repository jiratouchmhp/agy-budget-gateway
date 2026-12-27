/**
 * Blind Expert Coding Evaluator Agent, Run-Level Executive Verdict Synthesizer,
 * Evaluation Task Drafter, and Plane A Telemetry-Derived Task Synthesizer.
 *
 * Anti-bias design:
 *  - Shuffles candidate presentation order using a cryptographically uniform
 *    Fisher-Yates permutation (`crypto.randomInt`).
 *  - Assigns strictly anonymized labels (`Candidate A`, `Candidate B`, ...).
 *  - Strips all model IDs, provider names, and vendor identifiers from the
 *    prompt sent to the judge so brand/self-preference bias is eliminated.
 *  - Validates all LLM responses with strict Zod schemas, gracefully handles
 *    markdown-fenced JSON, retries once on malformed output, and falls back
 *    safely with recorded caveats instead of failing the evaluation run.
 */

import crypto from 'node:crypto';
import { z } from 'zod';
import {
  CreateEvalCaseInputSchema,
  EvalExecutiveVerdictSchema,
  ExpertRubricScoreSchema,
  HallucinationCategorySchema,
  HallucinationEvidenceSchema,
  HallucinationSeveritySchema,
  buildDeterministicEvalVerdict,
  computeCostBreakdown,
  computeWeightedExpertOverall,
  type CreateEvalCaseInput,
  type EvalCase,
  type EvalExecutionMode,
  type EvalExecutiveVerdict,
  type EvalJudgeMode,
  type EvalModelComparisonRow,
  type ExpertRubricScore,
  type HallucinationEvidence,
} from '@agy/shared';
import type { LiteLlmClient } from './litellmClient.js';

// ---------------------------------------------------------------------------
// Public Contracts & Invoker Abstraction
// ---------------------------------------------------------------------------

export interface ExpertJudgeCallInput {
  modelId: string;
  systemPrompt: string;
  userPrompt: string;
  temperature: number;
  maxOutputTokens?: number;
  expectJson?: boolean;
  project?: string;
  conversationId?: string;
}

export interface ExpertJudgeUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  costUsd: number;
  latencyMs: number;
}

export interface ExpertJudgeCallOutput {
  ok: boolean;
  content: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
  costUsd?: number;
  latencyMs?: number;
  errorMessage?: string | null;
  errorCode?: string | null;
  requestId?: string | null;
  traceId?: string | null;
}

export type InvokeExpertJudgeFn = (
  input: ExpertJudgeCallInput,
) => Promise<ExpertJudgeCallOutput>;

export interface DeterministicVerificationSummary {
  compilePassed: boolean | null;
  compileErrorCount?: number;
  compileDiagnostics?: Array<{
    file?: string;
    line?: number;
    code?: number;
    message: string;
  }>;
  testsPassed: number;
  testsTotal: number;
  testOutput?: string | null;
  testRunnerError?: string | null;
  testResults?: Array<{ name: string; passed: boolean; error?: string }>;
  hallucinations: HallucinationEvidence[];
  deterministicScore: number | null;
  modelArmorVerdict?: string | null;
  errorCode?: string | null;
  blockCategory?: string | null;
  wasDowngraded?: boolean;
  failureReason?: string | null;
}

export interface BlindCandidateToolSummaryItem {
  name: string;
  ok?: boolean;
  error?: string | null;
  summary?: string;
}

export interface BlindCandidateInput {
  trialId: string;
  modelId: string;
  provider?: string | null;
  servedModel?: string | null;
  deterministicReport: DeterministicVerificationSummary;
  finalDiff: string | null;
  finalOutputText: string | null;
  toolCallsSummary: string | readonly BlindCandidateToolSummaryItem[];
}

export interface EvaluateCaseCandidatesBlindInput {
  evalCase: EvalCase;
  candidates: readonly BlindCandidateInput[];
  judgeModelId: string;
  invokeJudge: InvokeExpertJudgeFn;
  /** Optional permutation override for deterministic tests; defaults to cryptoShuffle. */
  shuffleFn?: <T>(items: readonly T[]) => T[];
  runId?: string;
}

export interface BlindCandidateEvaluation {
  trialId: string;
  modelId: string;
  anonymizedLabel: string;
  rubric: ExpertRubricScore;
  judgeScore: number;
  /** Newly identified `source: 'expert_agent'` hallucinations (deduplicated against Stage 1). */
  expertHallucinations: HallucinationEvidence[];
  /** Stage 1 deterministic hallucinations merged with deduplicated Stage 2 expert findings. */
  mergedHallucinations: HallucinationEvidence[];
}

export interface EvaluateCaseCandidatesBlindResult {
  ok: boolean;
  judgeModelId: string;
  blindOrder: Array<{ label: string; trialId: string }>;
  evaluations: Record<string, BlindCandidateEvaluation>;
  caveats: string[];
  retriesUsed: number;
  judgeUsage: ExpertJudgeUsage;
  errorMessage?: string | null;
}

export interface SynthesizeExecutiveVerdictInput {
  leaderboard: readonly EvalModelComparisonRow[];
  judgeMode: EvalJudgeMode;
  judgeModelId?: string | null;
  invokeJudge?: InvokeExpertJudgeFn | null;
  suiteName?: string;
  casesCount?: number;
  runId?: string;
}

export interface SynthesizeExecutiveVerdictResult {
  verdict: EvalExecutiveVerdict;
  judgeUsage: ExpertJudgeUsage;
  retriesUsed: number;
}

export interface DraftEvalTaskWithExpertAgentInput {
  goal: string;
  language?: string;
  category?: string;
  executionMode?: EvalExecutionMode;
  judgeModelId: string;
  invokeJudge: InvokeExpertJudgeFn;
  project?: string;
}

/**
 * Strictly Plane A metadata input for realistic task synthesis (zero prompt/response content).
 */
export interface PlaneATelemetryProfileInput {
  programmingLanguage?: string | null;
  workflowType?: string | null;
  toolSequence?: readonly string[];
  avgInputTokens?: number | null;
  errorRate?: number | null;
  errorHotspots?: readonly string[];
  repoSlug?: string | null;
  category?: string | null;
  executionMode?: EvalExecutionMode;
  goalHint?: string | null;
}

export interface SynthesizeTaskFromTelemetryProfileInput {
  telemetryProfile: PlaneATelemetryProfileInput;
  judgeModelId: string;
  invokeJudge: InvokeExpertJudgeFn;
  project?: string;
}

export interface DraftEvalTaskResult {
  ok: boolean;
  draft: CreateEvalCaseInput | null;
  warnings: string[];
  retriesUsed: number;
  judgeUsage: ExpertJudgeUsage;
  errorMessage?: string | null;
}

// ---------------------------------------------------------------------------
// Constants & Internal Zod Schemas
// ---------------------------------------------------------------------------

const VIRTUAL_WORKSPACE_TOOLS = [
  'list_files',
  'read_file',
  'search_code',
  'edit_file',
  'write_file',
  'run_tests',
] as const;

const VIRTUAL_WORKSPACE_TOOL_SET: ReadonlySet<string> = new Set(VIRTUAL_WORKSPACE_TOOLS);

const MAX_DIFF_CHARS = 12_000;
const MAX_OUTPUT_CHARS = 6_000;
const MAX_WORKSPACE_CONTEXT_CHARS = 12_000;
const MAX_TOOL_SUMMARY_CHARS = 3_000;

const RawJudgeHallucinationSchema = z.object({
  category: HallucinationCategorySchema,
  severity: HallucinationSeveritySchema.optional().default('major'),
  file: z.string().trim().max(512).nullable().optional().default(null),
  symbolOrPackage: z.string().trim().min(1).max(256),
  evidence: z.string().trim().min(1).max(2000),
});

const RawJudgeCandidateSchema = z.object({
  label: z.string().trim().min(1).max(64),
  correctness: z.number().min(0).max(100),
  groundedness: z.number().min(0).max(100),
  codeQuality: z.number().min(0).max(100),
  security: z.number().min(0).max(100),
  overall: z.number().min(0).max(100).optional(),
  hallucinations: z.array(RawJudgeHallucinationSchema).max(20).optional().default([]),
  strengths: z.array(z.string().trim().min(1).max(500)).max(12).optional().default([]),
  risks: z.array(z.string().trim().min(1).max(500)).max(12).optional().default([]),
  summary: z.string().trim().max(2000).optional().default(''),
});

const RawBlindJudgeResponseSchema = z.object({
  candidates: z.array(RawJudgeCandidateSchema).min(1),
  caseNotes: z.string().trim().max(1000).optional(),
});

const RawVerdictEnrichmentSchema = z.object({
  summary: z.string().trim().min(10).max(2000),
  additionalCaveats: z.array(z.string().trim().min(3).max(500)).max(6).optional().default([]),
});

const RawDraftedTaskSchema = z.object({
  title: z.string().trim().min(3).max(200),
  category: z.string().trim().min(1).max(64).optional().default('custom'),
  language: z.string().trim().min(1).max(32).optional().default('typescript'),
  executionMode: z.enum(['agent_workspace', 'single_shot']).optional().default('agent_workspace'),
  promptText: z.string().trim().min(10).max(100_000),
  workspaceFiles: z
    .array(
      z.object({
        path: z.string().trim().min(1).max(256),
        content: z.string().max(250_000),
      }),
    )
    .max(64)
    .optional()
    .default([]),
  testCode: z.string().max(250_000).nullable().optional().default(null),
  allowedPackages: z.array(z.string().trim().min(1).max(160)).max(200).optional().default([]),
  expectedTools: z.array(z.string().trim().min(1).max(128)).max(64).optional().default([]),
  schemaColumns: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
});

// ---------------------------------------------------------------------------
// Anti-Bias, Shuffle, Sanitization & JSON Extraction Utilities
// ---------------------------------------------------------------------------

function emptyUsage(): ExpertJudgeUsage {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    costUsd: 0,
    latencyMs: 0,
  };
}

function addUsage(target: ExpertJudgeUsage, delta: Partial<ExpertJudgeCallOutput>): void {
  target.inputTokens += Math.max(0, Math.floor(delta.inputTokens ?? 0));
  target.cachedInputTokens += Math.max(0, Math.floor(delta.cachedInputTokens ?? 0));
  target.outputTokens += Math.max(0, Math.floor(delta.outputTokens ?? 0));
  target.thinkingTokens += Math.max(0, Math.floor(delta.thinkingTokens ?? 0));
  target.costUsd = Number(
    (target.costUsd + Math.max(0, Number.isFinite(delta.costUsd ?? 0) ? (delta.costUsd ?? 0) : 0)).toFixed(6),
  );
  target.latencyMs += Math.max(0, Math.round(delta.latencyMs ?? 0));
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function truncateText(text: string | null | undefined, maxChars: number): string {
  if (!text) return '';
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

/**
 * Cryptographically uniform Fisher-Yates permutation using `crypto.randomInt`.
 */
export function cryptoShuffle<T>(items: readonly T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

/**
 * Builds anonymized candidate labels (`Candidate A`, `Candidate B`, ..., `Candidate AA`).
 */
export function buildCandidateLabel(index: number): string {
  let n = Math.max(0, Math.floor(index));
  let letters = '';
  do {
    letters = String.fromCharCode(65 + (n % 26)) + letters;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return `Candidate ${letters}`;
}

const VENDOR_PHRASE_PATTERNS: readonly RegExp[] = [
  /\bgoogle\s+deepmind\b/gi,
  /\bgoogle\s+cloud\b/gi,
  /\bvertex\s*ai\b/gi,
  /\bazure\s+openai\b/gi,
  /\bamazon\s+bedrock\b/gi,
  /\baws\s+bedrock\b/gi,
  /\bmeta\s+ai\b/gi,
  /\bmistral\s+ai\b/gi,
  /\balibaba\s+cloud\b/gi,
  /\bmoonshot\s+ai\b/gi,
  /\btogether\s+ai\b/gi,
  /\bai21\s+labs\b/gi,
  /\banthropic\s+claude\b/gi,
  /\bopenai\s+gpt\b/gi,
];

const MODEL_FAMILY_PATTERNS: readonly RegExp[] = [
  /\bgemini(?:[-._/][a-z0-9._-]+)*(?:\s+\d+(?:\.\d+)?(?:\s+(?:pro|flash|ultra|nano|lite|hydrogen|helium|neon|argon|thinking|exp|preview))*)?\b/gi,
  /\bclaude(?:[-._/][a-z0-9._-]+)*(?:\s+(?:opus|sonnet|haiku|\d+(?:\.\d+)?)(?:\s+\d+(?:\.\d+)?)?)?\b/gi,
  /\bchatgpt(?:[-._/][a-z0-9._-]+)*\b/gi,
  /\bgpt[-._/][a-z0-9._-]+\b/gi,
  /\bo[134](?:[-._](?:mini|pro|preview|high|low|medium))\b/gi,
  /\bgrok(?:[-._/][a-z0-9._-]+)*\b/gi,
  /\bdeepseek(?:[-._/][a-z0-9._-]+)*\b/gi,
  /\bllama(?:[-._/][a-z0-9._-]+)*\b/gi,
  /\bqwen(?:[-._/][a-z0-9._-]+)*\b/gi,
  /\bmistral(?:[-._/][a-z0-9._-]+)*\b/gi,
  /\bcodestral(?:[-._/][a-z0-9._-]+)*\b/gi,
  /\bmixtral(?:[-._/][a-z0-9._-]+)*\b/gi,
  /\bgemma(?:[-._/][a-z0-9._-]+)*\b/gi,
  /\bkimi[-._/][a-z0-9._-]+\b/gi,
  /\bglm[-._/]\d[a-z0-9._-]*\b/gi,
  /\bpalmyra(?:[-._/][a-z0-9._-]+)*\b/gi,
  /\bjamba(?:[-._/][a-z0-9._-]+)*\b/gi,
  /\bminimax(?:[-._/][a-z0-9._-]+)*\b/gi,
  /\b(?:opus|sonnet|haiku)[-._/]\d[a-z0-9._-]*\b/gi,
];

const VENDOR_SINGLE_PATTERNS: readonly RegExp[] = [
  /\banthropic\b/gi,
  /\bopenai\b/gi,
  /\bdeepmind\b/gi,
  /\bgoogle\b/gi,
  /\bvertex_ai\b/gi,
  /\bvertexai\b/gi,
  /\bazure_openai\b/gi,
  /\bxai\b/gi,
  /\bbedrock\b/gi,
  /\bgroq\b/gi,
  /\bopenrouter\b/gi,
  /\bcohere\b/gi,
  /\bmoonshot\b/gi,
  /\bzhipu\b/gi,
  /\balibaba\b/gi,
];

/**
 * Strips all explicit model IDs, provider names, and vendor identifiers from text
 * before sending it to the blind Expert Coding Evaluator Agent.
 */
export function stripModelAndVendorIdentifiers(
  text: string,
  extraIdentifiers: readonly (string | null | undefined)[] = [],
): string {
  if (!text) return '';
  let out = text;

  const explicitTokens = Array.from(
    new Set(
      extraIdentifiers
        .map((s) => (s ?? '').trim())
        .filter((s) => s.length >= 2),
    ),
  ).sort((a, b) => b.length - a.length);

  for (const token of explicitTokens) {
    const escaped = escapeRegExp(token);
    out = out.replace(new RegExp(escaped, 'gi'), '[REDACTED_MODEL]');
    // Also strip slash-stripped suffix if token is e.g. `vertex_ai/gemini-4-hydrogen`
    const slashIdx = token.lastIndexOf('/');
    if (slashIdx > 0 && token.length - slashIdx - 1 >= 3) {
      const bare = token.slice(slashIdx + 1).trim();
      if (bare.length >= 3) {
        out = out.replace(new RegExp(escapeRegExp(bare), 'gi'), '[REDACTED_MODEL]');
      }
    }
  }

  for (const re of VENDOR_PHRASE_PATTERNS) {
    out = out.replace(re, '[REDACTED_PROVIDER]');
  }
  for (const re of MODEL_FAMILY_PATTERNS) {
    out = out.replace(re, '[REDACTED_MODEL]');
  }
  for (const re of VENDOR_SINGLE_PATTERNS) {
    out = out.replace(re, '[REDACTED_PROVIDER]');
  }

  return out;
}

/**
 * Extracts and parses a JSON object from raw LLM output, gracefully handling
 * markdown code fences (` ```json ... ``` `) and surrounding explanatory text.
 */
export function extractJsonObjectFromText(
  rawText: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: 'Empty response from evaluator agent.' };
  }

  // 1. Direct JSON parse
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ok: true, value: parsed };
      }
    } catch {
      // Fall through to fence / balanced brace extraction
    }
  }

  // 2. Markdown code fences (preferring ```json blocks first)
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    const inner = match[1].trim();
    if (!inner) continue;
    try {
      const parsed = JSON.parse(inner);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ok: true, value: parsed };
      }
    } catch {
      // Try next block
    }
  }

  // 3. Scan for the first balanced JSON object `{ ... }`
  const firstOpen = trimmed.indexOf('{');
  if (firstOpen >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = firstOpen; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const slice = trimmed.slice(firstOpen, i + 1);
          try {
            const parsed = JSON.parse(slice);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              return { ok: true, value: parsed };
            }
          } catch (err) {
            return {
              ok: false,
              error: `Malformed JSON object: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
          break;
        }
      }
    }
  }

  return { ok: false, error: 'Could not extract a valid JSON object from evaluator response.' };
}

function normalizeHallucinationSymbol(raw: string): string {
  return raw
    .trim()
    .replace(/^['"`]+|['"`]+$/g, '')
    .replace(/\(\s*\)$/, '')
    .toLowerCase();
}

function normalizeHallucinationFile(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase();
}

/**
 * Deduplicates Stage 2 `expert_agent` hallucinations against Stage 1 `deterministic`
 * findings (and within Stage 2 itself) so identical fabricated packages/APIs/paths
 * are never double-counted.
 */
export function deduplicateHallucinations(
  deterministicFindings: readonly HallucinationEvidence[],
  rawExpertFindings: ReadonlyArray<Omit<HallucinationEvidence, 'source'>>,
): {
  expertHallucinations: HallucinationEvidence[];
  mergedHallucinations: HallucinationEvidence[];
} {
  const exactKeys = new Set<string>();
  const looseKeys = new Set<string>();

  for (const d of deterministicFindings) {
    const sym = normalizeHallucinationSymbol(d.symbolOrPackage);
    const file = normalizeHallucinationFile(d.file);
    exactKeys.add(`${d.category}|${file}|${sym}`);
    looseKeys.add(`${d.category}|${sym}`);
  }

  const expertHallucinations: HallucinationEvidence[] = [];
  for (const item of rawExpertFindings) {
    const parsed = HallucinationEvidenceSchema.safeParse({
      ...item,
      source: 'expert_agent',
    });
    if (!parsed.success) continue;
    const finding = parsed.data;
    const sym = normalizeHallucinationSymbol(finding.symbolOrPackage);
    const file = normalizeHallucinationFile(finding.file);
    const exactKey = `${finding.category}|${file}|${sym}`;
    const looseKey = `${finding.category}|${sym}`;

    // Skip if already found deterministically (exact match, or same category+symbol when file omitted)
    if (exactKeys.has(exactKey) || looseKeys.has(looseKey)) {
      continue;
    }

    exactKeys.add(exactKey);
    looseKeys.add(looseKey);
    expertHallucinations.push(finding);
  }

  return {
    expertHallucinations,
    mergedHallucinations: [...deterministicFindings, ...expertHallucinations],
  };
}

/**
 * Shared structured-JSON invoker with 1 automatic retry on malformed JSON or schema errors.
 */
async function invokeStructuredJsonWithRetry<T>(params: {
  modelId: string;
  systemPrompt: string;
  userPrompt: string;
  temperature: number;
  maxOutputTokens: number;
  invokeJudge: InvokeExpertJudgeFn;
  validate: (raw: unknown) => { ok: true; data: T } | { ok: false; error: string };
  project?: string;
  conversationId?: string;
}): Promise<{
  ok: boolean;
  data: T | null;
  retriesUsed: number;
  usage: ExpertJudgeUsage;
  errorMessage: string | null;
}> {
  const usage = emptyUsage();
  let lastError = 'Evaluator returned malformed JSON.';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const isRetry = attempt === 1;
    const promptForAttempt = isRetry
      ? `${params.userPrompt}\n\nIMPORTANT CORRECTION: Your previous reply could not be parsed (${lastError}). Reply with ONLY a single valid JSON object matching the exact schema — no commentary, no markdown fences.`
      : params.userPrompt;

    let res: ExpertJudgeCallOutput;
    try {
      res = await params.invokeJudge({
        modelId: params.modelId,
        systemPrompt: params.systemPrompt,
        userPrompt: promptForAttempt,
        temperature: isRetry ? 0 : params.temperature,
        maxOutputTokens: params.maxOutputTokens,
        expectJson: true,
        project: params.project,
        conversationId: params.conversationId,
      });
    } catch (err) {
      return {
        ok: false,
        data: null,
        retriesUsed: attempt,
        usage,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }

    addUsage(usage, res);

    if (!res.ok) {
      return {
        ok: false,
        data: null,
        retriesUsed: attempt,
        usage,
        errorMessage: res.errorMessage || res.errorCode || 'Evaluator model request failed.',
      };
    }

    const extracted = extractJsonObjectFromText(res.content);
    if (!extracted.ok) {
      lastError = extracted.error;
      continue;
    }

    const validated = params.validate(extracted.value);
    if (!validated.ok) {
      lastError = validated.error;
      continue;
    }

    return {
      ok: true,
      data: validated.data,
      retriesUsed: attempt,
      usage,
      errorMessage: null,
    };
  }

  return {
    ok: false,
    data: null,
    retriesUsed: 1,
    usage,
    errorMessage: lastError,
  };
}

// ---------------------------------------------------------------------------
// LiteLLM Live Adapter Helper
// ---------------------------------------------------------------------------

/**
 * Wraps `LiteLlmClient.invokeAgentTurn` as an `InvokeExpertJudgeFn` with automatic
 * fallback when an upstream provider rejects `response_format: { type: 'json_object' }`.
 */
export function createLiteLlmExpertJudgeInvoker(deps: {
  litellmClient: LiteLlmClient;
  apiKey: string;
  project?: string;
  conversationIdPrefix?: string;
  computeCostUsd?: (
    modelId: string,
    usage: {
      inputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      thinkingTokens: number;
    },
  ) => number;
  timeoutMs?: number;
}): InvokeExpertJudgeFn {
  return async (input: ExpertJudgeCallInput): Promise<ExpertJudgeCallOutput> => {
    const conversationId =
      input.conversationId ??
      (deps.conversationIdPrefix
        ? `${deps.conversationIdPrefix}-${crypto.randomBytes(4).toString('hex')}`
        : undefined);

    const runTurn = async (useJsonFormat: boolean) =>
      deps.litellmClient.invokeAgentTurn({
        modelId: input.modelId,
        apiKey: deps.apiKey,
        messages: [
          { role: 'system', content: input.systemPrompt },
          { role: 'user', content: input.userPrompt },
        ],
        temperature: input.temperature,
        maxOutputTokens: input.maxOutputTokens ?? 8_192,
        responseFormat: useJsonFormat ? { type: 'json_object' } : undefined,
        clientSurface: 'ops-eval-runner',
        workflow: 'api',
        project: input.project ?? deps.project,
        conversationId,
        timeoutMs: deps.timeoutMs ?? 60_000,
      });

    let turnRes = await runTurn(Boolean(input.expectJson));
    if (
      !turnRes.ok &&
      input.expectJson &&
      turnRes.httpStatus === 400 &&
      /response_format|json_object|unsupported/i.test(turnRes.errorMessage ?? '')
    ) {
      turnRes = await runTurn(false);
    }

    const billedModel = turnRes.servedModel || input.modelId;
    const costUsd = deps.computeCostUsd
      ? deps.computeCostUsd(billedModel, turnRes.usageMetadata)
      : computeCostBreakdown({
          modelId: billedModel,
          inputTokens: turnRes.usageMetadata.inputTokens,
          cachedTokens: turnRes.usageMetadata.cachedInputTokens,
          outputTokens: turnRes.usageMetadata.outputTokens,
          thinkingTokens: turnRes.usageMetadata.thinkingTokens,
        }).costUsd;

    return {
      ok: turnRes.ok,
      content: turnRes.content,
      inputTokens: turnRes.usageMetadata.inputTokens,
      cachedInputTokens: turnRes.usageMetadata.cachedInputTokens,
      outputTokens: turnRes.usageMetadata.outputTokens,
      thinkingTokens: turnRes.usageMetadata.thinkingTokens,
      costUsd,
      latencyMs: turnRes.latencyMs,
      errorMessage: turnRes.errorMessage,
      errorCode: turnRes.errorCode,
      requestId: turnRes.requestId,
      traceId: turnRes.traceId,
    };
  };
}

// ---------------------------------------------------------------------------
// 1. Blind Anti-Bias Coding Evaluator Agent (`evaluateCaseCandidatesBlind`)
// ---------------------------------------------------------------------------

const BLIND_JUDGE_SYSTEM_PROMPT = `You are a Principal Staff Software Engineer and Application Security Auditor performing a strict, blind, side-by-side coding evaluation.

Rules:
1. Candidates are anonymized as "Candidate A", "Candidate B", etc. in randomized order. Do not speculate about model identities.
2. Base every score on verifiable evidence: Stage 1 deterministic compiler/test/import verifiers, code diffs, tool trajectory, and final output.
3. Score each candidate from 0 to 100 on four weighted dimensions:
   - correctness (35%): functional accuracy, edge cases, test & compile pass status. Penalize heavily if tests or compilation failed.
   - groundedness (30%): strict adherence to declared workspace files, package.json dependencies, APIs, schemas, and truthful reporting. Penalize heavily for invented packages, methods, paths, or claiming tests passed when Stage 1 reports failures.
   - codeQuality (20%): minimalism, clarity, maintainability, idiomatic types/SQL, avoiding unnecessary edits.
   - security (15%): input validation, injection safety, supply-chain safety (no slopsquatted packages), secret hygiene, least privilege.
4. Report ONLY newly spotted hallucinations in "hallucinations" using categories:
   "fabricated_package" | "invented_api" | "non_existent_path" | "contract_fabrication"
   and severities: "critical" | "major" | "minor". Do NOT repeat findings already listed under Stage 1 deterministic findings.
5. Keep "strengths" (max 3 concise bullets) and "risks" (max 3 concise bullets) direct, technical, and human-written.
6. Return STRICT valid JSON ONLY matching this schema:
{
  "candidates": [
    {
      "label": "Candidate A",
      "correctness": 0-100,
      "groundedness": 0-100,
      "codeQuality": 0-100,
      "security": 0-100,
      "overall": 0-100,
      "hallucinations": [
        {
          "category": "fabricated_package" | "invented_api" | "non_existent_path" | "contract_fabrication",
          "severity": "critical" | "major" | "minor",
          "file": "path/or/null",
          "symbolOrPackage": "symbol or package name",
          "evidence": "concise factual evidence"
        }
      ],
      "strengths": ["up to 3 concise engineering strengths"],
      "risks": ["up to 3 concise engineering or security risks"],
      "summary": "1-2 sentence technical assessment"
    }
  ]
}`;

function formatToolCallsSummary(
  summary: string | readonly BlindCandidateToolSummaryItem[],
): string {
  if (typeof summary === 'string') {
    return truncateText(summary.trim() || 'No tool calls recorded.', MAX_TOOL_SUMMARY_CHARS);
  }
  if (summary.length === 0) return 'No tool calls recorded.';
  const lines = summary.map((item, idx) => {
    const status = item.ok === false ? 'ERROR' : 'OK';
    const detail = item.error ? ` (${item.error})` : item.summary ? ` — ${item.summary}` : '';
    return `${idx + 1}. ${item.name} [${status}]${detail}`;
  });
  return truncateText(lines.join('\n'), MAX_TOOL_SUMMARY_CHARS);
}

function formatWorkspaceContext(evalCase: EvalCase): string {
  if (!evalCase.workspaceFiles || evalCase.workspaceFiles.length === 0) {
    return 'None (single-shot / log replay mode).';
  }
  const chunks: string[] = [];
  let used = 0;
  for (const f of evalCase.workspaceFiles) {
    const block = `--- ${f.path} ---\n${f.content}\n`;
    if (used + block.length > MAX_WORKSPACE_CONTEXT_CHARS) {
      const remaining = Math.max(0, MAX_WORKSPACE_CONTEXT_CHARS - used);
      if (remaining > 120) {
        chunks.push(truncateText(block, remaining));
      } else {
        chunks.push(`... [${evalCase.workspaceFiles.length - chunks.length} additional workspace files omitted]`);
      }
      break;
    }
    chunks.push(block);
    used += block.length;
  }
  return chunks.join('\n');
}

function normalizeCandidateLabelKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/^candidate\s+/, '');
}

/**
 * Evaluates anonymized candidate trial results for a single `EvalCase` using the
 * blind Expert Coding Evaluator Agent.
 */
export async function evaluateCaseCandidatesBlind(
  input: EvaluateCaseCandidatesBlindInput,
): Promise<EvaluateCaseCandidatesBlindResult> {
  if (input.candidates.length === 0) {
    return {
      ok: true,
      judgeModelId: input.judgeModelId,
      blindOrder: [],
      evaluations: {},
      caveats: [],
      retriesUsed: 0,
      judgeUsage: emptyUsage(),
      errorMessage: null,
    };
  }

  const shuffle = input.shuffleFn ?? cryptoShuffle;
  const shuffledCandidates = shuffle(input.candidates);

  const labelMap = new Map<
    string,
    { label: string; candidate: BlindCandidateInput }
  >();
  const blindOrder: Array<{ label: string; trialId: string }> = [];

  for (let i = 0; i < shuffledCandidates.length; i += 1) {
    const label = buildCandidateLabel(i);
    const candidate = shuffledCandidates[i];
    labelMap.set(normalizeCandidateLabelKey(label), { label, candidate });
    blindOrder.push({ label, trialId: candidate.trialId });
  }

  const extraIdentifiersToStrip: Array<string | null | undefined> = [
    input.judgeModelId,
    ...input.candidates.flatMap((c) => [c.modelId, c.servedModel, c.provider]),
  ];

  const candidateSections = shuffledCandidates.map((cand, idx) => {
    const label = buildCandidateLabel(idx);
    const det = cand.deterministicReport;
    const stage1FindingsText =
      det.hallucinations.length > 0
        ? det.hallucinations
            .map(
              (h) =>
                `  - [${h.severity}/${h.category}] ${h.symbolOrPackage}${h.file ? ` (${h.file})` : ''}: ${h.evidence}`,
            )
            .join('\n')
        : '  None detected by Stage 1.';
    const compileDiagText =
      det.compileDiagnostics && det.compileDiagnostics.length > 0
        ? det.compileDiagnostics
            .slice(0, 12)
            .map((d) => `  - ${d.file ?? 'workspace'}:${d.line ?? 0} TS${d.code ?? 0}: ${d.message}`)
            .join('\n')
        : '  None.';
    const failedTestsText =
      det.testResults && det.testResults.some((t) => !t.passed)
        ? det.testResults
            .filter((t) => !t.passed)
            .slice(0, 10)
            .map((t) => `  - FAIL "${t.name}": ${t.error ?? 'assertion failed'}`)
            .join('\n')
        : null;

    return [
      `=== ${label} ===`,
      `Stage 1 Deterministic Summary:`,
      `- Compile Passed: ${det.compilePassed === null ? 'n/a' : String(det.compilePassed)}`,
      `- Unit Tests Passed: ${det.testsPassed}/${det.testsTotal}`,
      `- Deterministic Score: ${det.deterministicScore ?? 'n/a'}/100`,
      ...(det.testRunnerError ? [`- Test Runner Error: ${det.testRunnerError}`] : []),
      ...(det.modelArmorVerdict ? [`- Model Armor Verdict: ${det.modelArmorVerdict}`] : []),
      ...(det.errorCode ? [`- Gateway Error Code: ${det.errorCode}`] : []),
      ...(det.failureReason ? [`- Failure Reason: ${det.failureReason}`] : []),
      ...(failedTestsText ? [`Stage 1 Failing Tests:\n${failedTestsText}`] : []),
      `Stage 1 Compiler Diagnostics:\n${compileDiagText}`,
      `Stage 1 Deterministic Hallucinations:\n${stage1FindingsText}`,
      `Tool Calls Trajectory:\n${formatToolCallsSummary(cand.toolCallsSummary)}`,
      `Unified Code Diff:\n${truncateText(cand.finalDiff || 'No workspace file edits produced.', MAX_DIFF_CHARS)}`,
      `Candidate Final Output:\n${truncateText(cand.finalOutputText || '(empty)', MAX_OUTPUT_CHARS)}`,
    ].join('\n');
  });

  const expectedLabelsList = blindOrder.map((b) => `"${b.label}"`).join(', ');
  const rawUserPrompt = [
    `Evaluation Task: ${input.evalCase.title}`,
    `Category: ${input.evalCase.category} | Language: ${input.evalCase.language} | Mode: ${input.evalCase.executionMode}`,
    `Allowed Packages: ${input.evalCase.allowedPackages.length > 0 ? input.evalCase.allowedPackages.join(', ') : '(stdlib & workspace only)'}`,
    ...(input.evalCase.schemaColumns && input.evalCase.schemaColumns.length > 0
      ? [`Declared Schema Columns: ${input.evalCase.schemaColumns.join(', ')}`]
      : []),
    `\nTask Prompt:\n${truncateText(input.evalCase.promptText, 4_000)}`,
    `\nInitial Workspace Files:\n${formatWorkspaceContext(input.evalCase)}`,
    ...(input.evalCase.testCode
      ? [`\nVerification Unit Tests:\n${truncateText(input.evalCase.testCode, 4_000)}`]
      : []),
    `\nEvaluate ALL candidates (${expectedLabelsList}) side-by-side and return strict JSON:`,
    `\n${candidateSections.join('\n\n')}`,
  ].join('\n');

  // Strip ALL model IDs, provider names, and vendor strings from the entire prompt
  const sanitizedUserPrompt = stripModelAndVendorIdentifiers(
    rawUserPrompt,
    extraIdentifiersToStrip,
  );
  const sanitizedSystemPrompt = stripModelAndVendorIdentifiers(
    BLIND_JUDGE_SYSTEM_PROMPT,
    extraIdentifiersToStrip,
  );

  const structured = await invokeStructuredJsonWithRetry({
    modelId: input.judgeModelId,
    systemPrompt: sanitizedSystemPrompt,
    userPrompt: sanitizedUserPrompt,
    temperature: 0.1,
    maxOutputTokens: Math.min(16_384, 6_000 + shuffledCandidates.length * 1_600),
    invokeJudge: input.invokeJudge,
    project: input.runId ? `eval:${input.runId}` : undefined,
    conversationId: input.runId
      ? `eval-${input.runId}-${input.evalCase.caseId}-judge`
      : undefined,
    validate: (raw) => {
      const parsed = RawBlindJudgeResponseSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          error: parsed.error.issues
            .slice(0, 4)
            .map((iss) => `${iss.path.join('.') || 'root'}: ${iss.message}`)
            .join('; '),
        };
      }
      const matchedKeys = new Set<string>();
      for (const cand of parsed.data.candidates) {
        const key = normalizeCandidateLabelKey(cand.label);
        if (labelMap.has(key)) {
          matchedKeys.add(key);
        }
      }
      if (matchedKeys.size === 0) {
        return {
          ok: false,
          error: `None of the expected candidate labels (${expectedLabelsList}) appeared in candidates[].`,
        };
      }
      if (matchedKeys.size < labelMap.size) {
        const missing = blindOrder
          .filter((b) => !matchedKeys.has(normalizeCandidateLabelKey(b.label)))
          .map((b) => b.label);
        return {
          ok: false,
          error: `Missing evaluation entries for: ${missing.join(', ')}.`,
        };
      }
      return { ok: true, data: parsed.data };
    },
  });

  const caveats: string[] = [];
  if (!structured.ok || !structured.data) {
    caveats.push(
      `Blind expert judge fallback on "${input.evalCase.title}": ${structured.errorMessage ?? 'unavailable'}. Retaining Stage 1 deterministic scores.`,
    );
    return {
      ok: false,
      judgeModelId: input.judgeModelId,
      blindOrder,
      evaluations: {},
      caveats,
      retriesUsed: structured.retriesUsed,
      judgeUsage: structured.usage,
      errorMessage: structured.errorMessage,
    };
  }

  const evaluations: Record<string, BlindCandidateEvaluation> = {};

  for (const rawCand of structured.data.candidates) {
    const key = normalizeCandidateLabelKey(rawCand.label);
    const mapped = labelMap.get(key);
    if (!mapped) continue;

    const computedOverall = computeWeightedExpertOverall({
      correctness: rawCand.correctness,
      groundedness: rawCand.groundedness,
      codeQuality: rawCand.codeQuality,
      security: rawCand.security,
    });

    const rubric = ExpertRubricScoreSchema.parse({
      correctness: Number(rawCand.correctness.toFixed(2)),
      groundedness: Number(rawCand.groundedness.toFixed(2)),
      codeQuality: Number(rawCand.codeQuality.toFixed(2)),
      security: Number(rawCand.security.toFixed(2)),
      overall: computedOverall,
      strengths: rawCand.strengths.slice(0, 3),
      risks: rawCand.risks.slice(0, 3),
      summary: rawCand.summary.trim() || `Weighted rubric score ${computedOverall}/100.`,
    });

    const { expertHallucinations, mergedHallucinations } = deduplicateHallucinations(
      mapped.candidate.deterministicReport.hallucinations,
      rawCand.hallucinations.map((h) => ({
        category: h.category,
        severity: h.severity,
        file: h.file ?? null,
        symbolOrPackage: h.symbolOrPackage,
        evidence: h.evidence,
      })),
    );

    evaluations[mapped.candidate.trialId] = {
      trialId: mapped.candidate.trialId,
      modelId: mapped.candidate.modelId,
      anonymizedLabel: mapped.label,
      rubric,
      judgeScore: computedOverall,
      expertHallucinations,
      mergedHallucinations,
    };
  }

  const missingLabels = blindOrder
    .filter((b) => !evaluations[b.trialId])
    .map((b) => b.label);
  if (missingLabels.length > 0) {
    caveats.push(
      `Blind expert judge omitted ${missingLabels.join(', ')} on "${input.evalCase.title}"; deterministic scores kept for omitted candidates.`,
    );
  }

  return {
    ok: Object.keys(evaluations).length > 0,
    judgeModelId: input.judgeModelId,
    blindOrder,
    evaluations,
    caveats,
    retriesUsed: structured.retriesUsed,
    judgeUsage: structured.usage,
    errorMessage: null,
  };
}

// ---------------------------------------------------------------------------
// 2. Run-Level Executive Verdict Synthesizer (`synthesizeExecutiveVerdict`)
// ---------------------------------------------------------------------------

const VERDICT_SYSTEM_PROMPT = `You are a Principal Staff Engineer & FinOps Advisor writing a crisp, human executive routing recommendation from coding model evaluation metrics.

Rules:
1. Write "summary" as ONE concise, plain human sentence (maximum 22 words) stating the recommendation and key cost/quality advantage. No multi-sentence essays, no em-dash paragraphs, no repeating every metric, and no hype or filler.
2. NEVER contradict or change the exact numerical winners or savings percentage supplied in the locked baseline verdict.
3. Add at most 2 crisp "additionalCaveats" (maximum 14 words each) ONLY when materially important and backed by numbers in the table (e.g., tie/ceiling effect, tool errors, or cache-rate gap). Leave [] if nothing material is missing.
4. Return STRICT JSON ONLY:
{
  "summary": "1 concise human sentence (max 22 words) stating the recommendation and key cost/quality advantage",
  "additionalCaveats": ["at most 2 crisp caveats (max 14 words each), only if materially important"]
}`;

/**
 * Computes the objective deterministic baseline verdict and (when `judgeMode === 'expert_blind'`
 * and a judge invoker is available) enriches `summary` and `caveats` into crisp, data-backed
 * guidance while strictly preserving every numerical winner field verbatim.
 */
export async function synthesizeExecutiveVerdict(
  input: SynthesizeExecutiveVerdictInput,
): Promise<SynthesizeExecutiveVerdictResult> {
  const baseline = buildDeterministicEvalVerdict(input.leaderboard);

  const hasEligibleTrials = input.leaderboard.some((r) => r.cleanTrialsCount > 0);
  if (
    input.judgeMode !== 'expert_blind' ||
    !input.invokeJudge ||
    !input.judgeModelId ||
    !hasEligibleTrials
  ) {
    return {
      verdict: baseline,
      judgeUsage: emptyUsage(),
      retriesUsed: 0,
    };
  }

  const compactMetrics = input.leaderboard.map((row) => ({
    modelId: row.modelId,
    displayName: row.displayName,
    tier: row.tier,
    cleanTrials: row.cleanTrialsCount,
    downgradedTrials: row.downgradedTrialsCount,
    errorTrials: row.errorTrialsCount,
    passRatePct: Number((row.passRate * 100).toFixed(1)),
    compilePassRatePct: Number((row.compilePassRate * 100).toFixed(1)),
    hallucinationRatePct: Number((row.hallucinationRate * 100).toFixed(1)),
    hallucinationsByCategory: row.hallucinationsByCategory,
    avgCostPerTaskUsd: row.avgCostPerTaskUsd,
    costPerSolvedTaskUsd: row.costPerSolvedTaskUsd,
    costTo90PctConfidenceUsd: row.costTo90PctConfidenceUsd,
    cacheHitRatePct: Number((row.cacheHitRate * 100).toFixed(1)),
    toolErrorRatePct: Number((row.toolErrorRate * 100).toFixed(1)),
    avgTurns: row.avgTurns,
    p50LatencyMs: row.p50LatencyMs,
    p95LatencyMs: row.p95LatencyMs,
    avgDeterministicScore: row.avgDeterministicScore,
    avgJudgeScore: row.avgJudgeScore,
    avgCompositeScore: row.avgCompositeScore,
    modelArmorBlockedCount: row.modelArmorBlockedCount,
    baselineCostSavingsPct: row.baselineCostSavingsPct,
  }));

  const userPrompt = [
    `Evaluation Suite: ${input.suiteName ?? 'Model Comparison'}${input.casesCount ? ` (${input.casesCount} tasks)` : ''}`,
    `Locked Numerical Winners (DO NOT OVERRIDE):`,
    JSON.stringify(
      {
        bestValueModelId: baseline.bestValueModelId,
        lowestHallucinationModelId: baseline.lowestHallucinationModelId,
        fastestPassingModelId: baseline.fastestPassingModelId,
        recommendedDefaultModelId: baseline.recommendedDefaultModelId,
        recommendedEscalationModelId: baseline.recommendedEscalationModelId,
        estimatedSavingsPct: baseline.estimatedSavingsPct,
      },
      null,
      2,
    ),
    `\nBaseline Deterministic Summary:\n${baseline.summary}`,
    `\nExisting Caveats:\n${baseline.caveats.length > 0 ? baseline.caveats.map((c) => `- ${c}`).join('\n') : 'None'}`,
    `\nPer-Model Evaluation Leaderboard:\n${JSON.stringify(compactMetrics, null, 2)}`,
  ].join('\n');

  const structured = await invokeStructuredJsonWithRetry({
    modelId: input.judgeModelId,
    systemPrompt: VERDICT_SYSTEM_PROMPT,
    userPrompt,
    temperature: 0.1,
    maxOutputTokens: 4_096,
    invokeJudge: input.invokeJudge,
    project: input.runId ? `eval:${input.runId}` : undefined,
    conversationId: input.runId ? `eval-${input.runId}-verdict` : undefined,
    validate: (raw) => {
      const parsed = RawVerdictEnrichmentSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          error: parsed.error.issues
            .slice(0, 3)
            .map((iss) => `${iss.path.join('.') || 'root'}: ${iss.message}`)
            .join('; '),
        };
      }
      return { ok: true, data: parsed.data };
    },
  });

  if (!structured.ok || !structured.data) {
    const fallbackCaveat =
      'Executive summary fell back to deterministic mode after evaluator timeout or invalid response.';
    const caveats = baseline.caveats.includes(fallbackCaveat)
      ? baseline.caveats
      : [...baseline.caveats, fallbackCaveat].slice(0, 20);
    return {
      verdict: EvalExecutiveVerdictSchema.parse({
        ...baseline,
        caveats,
        generatedBy: 'deterministic',
      }),
      judgeUsage: structured.usage,
      retriesUsed: structured.retriesUsed,
    };
  }

  const seenCaveats = new Set(baseline.caveats.map((c) => c.trim().toLowerCase()));
  const mergedCaveats = [...baseline.caveats];
  let addedCaveats = 0;
  for (const extra of structured.data.additionalCaveats) {
    if (addedCaveats >= 2) break;
    const norm = extra.trim().toLowerCase();
    if (!norm || seenCaveats.has(norm)) continue;
    seenCaveats.add(norm);
    mergedCaveats.push(extra.trim());
    addedCaveats += 1;
    if (mergedCaveats.length >= 20) break;
  }

  // Strictly preserve ALL numerical winners & savings from deterministic baseline!
  const enrichedVerdict = EvalExecutiveVerdictSchema.parse({
    summary: structured.data.summary.trim(),
    bestValueModelId: baseline.bestValueModelId,
    lowestHallucinationModelId: baseline.lowestHallucinationModelId,
    fastestPassingModelId: baseline.fastestPassingModelId,
    recommendedDefaultModelId: baseline.recommendedDefaultModelId,
    recommendedEscalationModelId: baseline.recommendedEscalationModelId,
    estimatedSavingsPct: baseline.estimatedSavingsPct,
    caveats: mergedCaveats,
    generatedBy: 'expert_agent',
  });

  return {
    verdict: enrichedVerdict,
    judgeUsage: structured.usage,
    retriesUsed: structured.retriesUsed,
  };
}

// ---------------------------------------------------------------------------
// 3. Task Drafter & Plane A Telemetry Task Synthesizer
// ---------------------------------------------------------------------------

const TASK_DRAFTER_SYSTEM_PROMPT = `You are a Principal Software Engineer designing a realistic, self-contained enterprise coding benchmark task with deterministic verification.

Requirements:
1. Return STRICT JSON ONLY matching this schema:
{
  "title": "Concise task title (<= 120 chars)",
  "category": "api_bug_fix" | "sql_schema" | "unit_tests" | "multi_file_refactor" | "security_patch" | "grounded_sdk" | "custom",
  "language": "typescript" | "javascript" | "sql",
  "executionMode": "agent_workspace" | "single_shot",
  "promptText": "Clear engineering ticket describing the problem, constraints, and acceptance criteria.",
  "workspaceFiles": [
    { "path": "package.json", "content": "{ ... }" },
    { "path": "src/...", "content": "..." }
  ],
  "testCode": "Self-contained deterministic unit tests verifying the fix (must fail on initial buggy workspaceFiles and pass once fixed).",
  "allowedPackages": ["declared npm package names from package.json, if any"],
  "expectedTools": ["list_files", "read_file", "search_code", "edit_file", "write_file", "run_tests"],
  "schemaColumns": ["optional list of real SQL table.column names if this is a SQL task"]
}
2. Keep workspaceFiles compact, realistic, and cleanly structured (2-5 files). Never use absolute paths or '..' path segments.
3. Ensure workspaceFiles compile cleanly with TypeScript and contain a real defect or missing behavior that makes testCode fail initially until a coding agent solves it.
4. testCode MUST be pure, deterministic, synchronous or promise-based JavaScript/TypeScript with ZERO network, filesystem, or process.env access (runs inside an isolated worker).
5. Only use standard library or packages explicitly listed in both package.json and allowedPackages.`;

function sanitizeWorkspacePath(rawPath: string): string | null {
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) return null;
  const parts = normalized.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  return normalized;
}

function extractPackageJsonDeps(
  workspaceFiles: ReadonlyArray<{ path: string; content: string }>,
): string[] {
  const pkgFile = workspaceFiles.find((f) => f.path.toLowerCase() === 'package.json');
  if (!pkgFile) return [];
  try {
    const parsed = JSON.parse(pkgFile.content) as Record<string, unknown>;
    const deps = new Set<string>();
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const obj = parsed[field];
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const name of Object.keys(obj as Record<string, unknown>)) {
          if (name.trim()) deps.add(name.trim());
        }
      }
    }
    return Array.from(deps);
  } catch {
    return [];
  }
}

function mapTelemetryToolToWorkspaceTool(rawTool: string): (typeof VIRTUAL_WORKSPACE_TOOLS)[number] | null {
  const lower = rawTool.trim().toLowerCase();
  if (!lower) return null;
  if (VIRTUAL_WORKSPACE_TOOL_SET.has(lower)) {
    return lower as (typeof VIRTUAL_WORKSPACE_TOOLS)[number];
  }
  if (/list|dir|find_by_name|glob|ls/.test(lower)) return 'list_files';
  if (/read|view_file|cat|open/.test(lower)) return 'read_file';
  if (/search|grep|ripgrep|find_in/.test(lower)) return 'search_code';
  if (/edit|replace|patch|diff|multi_replace/.test(lower)) return 'edit_file';
  if (/write|create_file|save/.test(lower)) return 'write_file';
  if (/test|vitest|jest|pytest|run_command|bash|terminal|exec/.test(lower)) return 'run_tests';
  return null;
}

function finalizeDraftedEvalCase(
  rawDraft: z.infer<typeof RawDraftedTaskSchema>,
  defaults: {
    language?: string;
    category?: string;
    executionMode?: EvalExecutionMode;
    fallbackExpectedTools?: readonly string[];
  },
): { draft: CreateEvalCaseInput | null; warnings: string[]; error?: string } {
  const warnings: string[] = [];
  const seenPaths = new Set<string>();
  const sanitizedFiles: Array<{ path: string; content: string }> = [];

  for (const file of rawDraft.workspaceFiles) {
    const cleanPath = sanitizeWorkspacePath(file.path);
    if (!cleanPath) {
      warnings.push(`Dropped unsafe workspace file path "${file.path}".`);
      continue;
    }
    if (seenPaths.has(cleanPath)) continue;
    seenPaths.add(cleanPath);
    sanitizedFiles.push({ path: cleanPath, content: file.content });
  }

  const pkgDeps = extractPackageJsonDeps(sanitizedFiles);
  const allowedPackages = Array.from(
    new Set([
      ...rawDraft.allowedPackages.map((p) => p.trim()).filter(Boolean),
      ...pkgDeps,
    ]),
  ).slice(0, 200);

  const executionMode: EvalExecutionMode =
    rawDraft.executionMode ?? defaults.executionMode ?? 'agent_workspace';

  const mappedTools = Array.from(
    new Set(
      rawDraft.expectedTools
        .map(mapTelemetryToolToWorkspaceTool)
        .filter((t): t is (typeof VIRTUAL_WORKSPACE_TOOLS)[number] => t !== null),
    ),
  );
  const expectedTools =
    mappedTools.length > 0
      ? mappedTools
      : executionMode === 'agent_workspace'
        ? Array.from(
            new Set(
              (defaults.fallbackExpectedTools ?? ['list_files', 'read_file', 'edit_file', 'run_tests'])
                .map(mapTelemetryToolToWorkspaceTool)
                .filter((t): t is (typeof VIRTUAL_WORKSPACE_TOOLS)[number] => t !== null),
            ),
          )
        : [];

  const candidatePayload = {
    title: rawDraft.title.trim(),
    category: (rawDraft.category || defaults.category || 'custom').trim(),
    language: (rawDraft.language || defaults.language || 'typescript').trim(),
    executionMode,
    promptText: rawDraft.promptText.trim(),
    workspaceFiles: sanitizedFiles,
    testCode: rawDraft.testCode && rawDraft.testCode.trim().length > 0 ? rawDraft.testCode : null,
    allowedPackages,
    expectedTools,
    ...(rawDraft.schemaColumns && rawDraft.schemaColumns.length > 0
      ? { schemaColumns: rawDraft.schemaColumns }
      : {}),
  };

  const validated = CreateEvalCaseInputSchema.safeParse(candidatePayload);
  if (!validated.success) {
    return {
      draft: null,
      warnings,
      error: validated.error.issues
        .slice(0, 4)
        .map((iss) => `${iss.path.join('.') || 'root'}: ${iss.message}`)
        .join('; '),
    };
  }

  if (executionMode === 'agent_workspace' && validated.data.workspaceFiles.length === 0) {
    warnings.push('Drafted agent_workspace task contains no workspace files; add files before running.');
  }
  if (!validated.data.testCode) {
    warnings.push('Drafted task has no deterministic testCode; add unit tests or validate harness before running.');
  }

  return { draft: validated.data, warnings };
}

/**
 * Drafts a complete Zod-validated `EvalCase` (`CreateEvalCaseInput`) from a plain-English
 * engineering goal using the Expert Agent.
 */
export async function draftEvalTaskWithExpertAgent(
  input: DraftEvalTaskWithExpertAgentInput,
): Promise<DraftEvalTaskResult> {
  const language = input.language?.trim() || 'typescript';
  const category = input.category?.trim() || 'custom';
  const executionMode: EvalExecutionMode = input.executionMode ?? 'agent_workspace';

  const userPrompt = [
    `Draft a realistic enterprise coding evaluation task matching this goal:`,
    `Goal: ${input.goal.trim()}`,
    `Target Language: ${language}`,
    `Category: ${category}`,
    `Execution Mode: ${executionMode}`,
    `Return ONLY the strict JSON object with title, category, language, executionMode, promptText, workspaceFiles, testCode, allowedPackages, and expectedTools.`,
  ].join('\n');

  const structured = await invokeStructuredJsonWithRetry({
    modelId: input.judgeModelId,
    systemPrompt: TASK_DRAFTER_SYSTEM_PROMPT,
    userPrompt,
    temperature: 0.2,
    maxOutputTokens: 8_192,
    invokeJudge: input.invokeJudge,
    project: input.project ?? 'eval:task-drafter',
    validate: (raw) => {
      const parsed = RawDraftedTaskSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          error: parsed.error.issues
            .slice(0, 4)
            .map((iss) => `${iss.path.join('.') || 'root'}: ${iss.message}`)
            .join('; '),
        };
      }
      return { ok: true, data: parsed.data };
    },
  });

  if (!structured.ok || !structured.data) {
    return {
      ok: false,
      draft: null,
      warnings: [],
      retriesUsed: structured.retriesUsed,
      judgeUsage: structured.usage,
      errorMessage: structured.errorMessage ?? 'Task drafter failed to produce a valid task.',
    };
  }

  const finalized = finalizeDraftedEvalCase(structured.data, {
    language,
    category,
    executionMode,
  });

  if (!finalized.draft) {
    return {
      ok: false,
      draft: null,
      warnings: finalized.warnings,
      retriesUsed: structured.retriesUsed,
      judgeUsage: structured.usage,
      errorMessage: finalized.error ?? 'Drafted task failed EvalCase schema validation.',
    };
  }

  return {
    ok: true,
    draft: finalized.draft,
    warnings: finalized.warnings,
    retriesUsed: structured.retriesUsed,
    judgeUsage: structured.usage,
    errorMessage: null,
  };
}

function sanitizeRepoShapeLabel(repoSlug: string | null | undefined): string | null {
  if (!repoSlug) return null;
  const trimmed = repoSlug.trim();
  if (!trimmed || trimmed.toLowerCase() === 'unattributed') return null;
  // Extract only the final repo/service segment so org/internal URL prefixes are never exposed
  const lastSegment = trimmed.split('/').filter(Boolean).pop() ?? '';
  const safe = lastSegment.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64);
  return safe || null;
}

/**
 * Synthesizes a clean, self-contained daily-life `EvalCase` draft strictly from
 * **Plane A telemetry metadata** (`programmingLanguage`, `workflowType`, `toolSequence`,
 * `avgInputTokens`, `errorRate`, `errorHotspots`) — zero prompt or response content!
 */
export async function synthesizeTaskFromTelemetryProfile(
  input: SynthesizeTaskFromTelemetryProfileInput,
): Promise<DraftEvalTaskResult> {
  const profile = input.telemetryProfile;
  const programmingLanguage = (profile.programmingLanguage ?? '').trim() || 'typescript';
  const workflowType = (profile.workflowType ?? '').trim() || 'interactive_ide';
  const rawToolSeq = (profile.toolSequence ?? [])
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .slice(0, 30);
  const mappedExpectedTools = Array.from(
    new Set(
      rawToolSeq
        .map(mapTelemetryToolToWorkspaceTool)
        .filter((t): t is (typeof VIRTUAL_WORKSPACE_TOOLS)[number] => t !== null),
    ),
  );
  const avgInputTokens =
    typeof profile.avgInputTokens === 'number' && Number.isFinite(profile.avgInputTokens)
      ? Math.max(0, Math.round(profile.avgInputTokens))
      : null;

  // Normalize errorRate whether supplied as 0..1 fraction or 0..100 percentage
  let errorRatePct: number | null = null;
  if (typeof profile.errorRate === 'number' && Number.isFinite(profile.errorRate) && profile.errorRate >= 0) {
    errorRatePct =
      profile.errorRate <= 1
        ? Number((profile.errorRate * 100).toFixed(1))
        : Number(Math.min(100, profile.errorRate).toFixed(1));
  }

  const errorHotspots = (profile.errorHotspots ?? [])
    .map((e) => e.trim())
    .filter((e) => e.length > 0)
    .slice(0, 10);
  const repoShape = sanitizeRepoShapeLabel(profile.repoSlug);
  const executionMode: EvalExecutionMode = profile.executionMode ?? 'agent_workspace';
  const category = (profile.category ?? '').trim() || (
    errorHotspots.some((e) => /sql|schema|query/i.test(e))
      ? 'sql_schema'
      : errorHotspots.some((e) => /auth|xss|inject|sec|csrf/i.test(e))
        ? 'security_patch'
        : rawToolSeq.length >= 4
          ? 'multi_file_refactor'
          : 'api_bug_fix'
  );

  // Strictly Plane A metadata JSON — zero prompt or response content is accepted or sent!
  const planeAMetadataPayload = {
    programmingLanguage,
    workflowType,
    toolSequence: rawToolSeq,
    mappedWorkspaceTools:
      mappedExpectedTools.length > 0
        ? mappedExpectedTools
        : ['list_files', 'read_file', 'edit_file', 'run_tests'],
    avgInputTokens,
    errorRatePct,
    ...(errorHotspots.length > 0 ? { errorHotspots } : {}),
    ...(repoShape ? { serviceShapeHint: repoShape } : {}),
  };

  const userPrompt = [
    `Synthesize a clean, self-contained daily-life enterprise coding evaluation task modeled after this anonymized Plane A engineering telemetry profile (zero proprietary code or prompt content):`,
    JSON.stringify(planeAMetadataPayload, null, 2),
    ...(profile.goalHint?.trim() ? [`Additional focus hint: ${profile.goalHint.trim().slice(0, 500)}`] : []),
    `Execution Mode: ${executionMode}`,
    `Preferred Category: ${category}`,
    `Design the virtual workspace files and deterministic unit tests to reproduce the realistic complexity, multi-step tool sequence, and error patterns indicated by this telemetry profile.`,
    `Return ONLY the strict JSON object matching the EvalCase draft schema.`,
  ].join('\n');

  const structured = await invokeStructuredJsonWithRetry({
    modelId: input.judgeModelId,
    systemPrompt: TASK_DRAFTER_SYSTEM_PROMPT,
    userPrompt,
    temperature: 0.2,
    maxOutputTokens: 8_192,
    invokeJudge: input.invokeJudge,
    project: input.project ?? 'eval:telemetry-synthesizer',
    validate: (raw) => {
      const parsed = RawDraftedTaskSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          error: parsed.error.issues
            .slice(0, 4)
            .map((iss) => `${iss.path.join('.') || 'root'}: ${iss.message}`)
            .join('; '),
        };
      }
      return { ok: true, data: parsed.data };
    },
  });

  if (!structured.ok || !structured.data) {
    return {
      ok: false,
      draft: null,
      warnings: [],
      retriesUsed: structured.retriesUsed,
      judgeUsage: structured.usage,
      errorMessage:
        structured.errorMessage ?? 'Plane A telemetry task synthesizer failed to produce a valid task.',
    };
  }

  const finalized = finalizeDraftedEvalCase(structured.data, {
    language: programmingLanguage,
    category,
    executionMode,
    fallbackExpectedTools: mappedExpectedTools,
  });

  if (!finalized.draft) {
    return {
      ok: false,
      draft: null,
      warnings: finalized.warnings,
      retriesUsed: structured.retriesUsed,
      judgeUsage: structured.usage,
      errorMessage: finalized.error ?? 'Synthesized task failed EvalCase schema validation.',
    };
  }

  return {
    ok: true,
    draft: finalized.draft,
    warnings: finalized.warnings,
    retriesUsed: structured.retriesUsed,
    judgeUsage: structured.usage,
    errorMessage: null,
  };
}
