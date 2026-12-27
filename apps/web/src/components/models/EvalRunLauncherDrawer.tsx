import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  EVAL_DEFAULT_MAX_BUDGET_USD,
  EVAL_HARD_MAX_BUDGET_USD,
  compareModelsNewestFirst,
  isModelSelectableForRouting,
  type CreateEvalCaseInput,
  type EvalJudgeMode,
  type EvalLogCandidate,
  type EvalRunDetail,
  type EvalSuite,
  type ModelCatalogEntry,
  type ValidateEvalTaskResult,
} from '@agy/shared';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  FileCode2,
  FlaskConical,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  Wand2,
  Wrench,
  XCircle,
} from 'lucide-react';
import {
  cancelEvalRun,
  createEvalRun,
  createEvalSuite,
  draftEvalTask,
  getEvalLogCandidates,
  getEvalRunDetail,
  isEvalRunActive,
  stepEvalRun,
  validateEvalTask,
  type EvalOverviewApiResponse,
} from '../../api/evals';
import { cn } from '../../utils/cn';
import {
  formatCurrency,
  formatLatency,
  formatProviderLabel,
  formatTierLabel,
  formatTokens,
  pluralize,
} from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { Callout } from '../ui/Callout';
import { Chip } from '../ui/Chip';
import { Choices } from '../ui/Choices';
import { VendorMark } from '../ui/Face';
import { Segmented } from '../ui/KpiTabs';
import { RequestPath, type PathStep } from '../viz';
import { egressOf, shortRate } from './catalog/modelText';

export interface EvalRunLauncherDrawerProps {
  open: boolean;
  onClose: () => void;
  overview: EvalOverviewApiResponse;
  catalogModels: readonly ModelCatalogEntry[];
  initialSourceMode?: 'logs' | 'scratch';
  initialStep?: 1 | 2;
  initialSuiteId?: string | null;
  initialLogSubMode?: 'logs_telemetry' | 'logs_soc';
  initialLogCandidates?: readonly EvalLogCandidate[];
  onRunCreatedOrUpdated: (detail: EvalRunDetail) => void;
  onSuiteSaved?: (suite: EvalSuite) => void;
}

interface EditableCaseDraft extends CreateEvalCaseInput {
  localId: string;
  selected: boolean;
  validation?: ValidateEvalTaskResult | null;
  validating?: boolean;
  expanded?: boolean;
}

const QUICK_BUDGET_PRESETS = [1, 2, 5, 10, 25, 50, 100] as const;

const CATEGORY_LABELS: Record<string, string> = {
  bug_fix: 'Bug fix',
  sql_schema: 'SQL & schema',
  unit_testing: 'Unit tests',
  refactor: 'Refactor',
  security: 'Security',
  grounded_sdk: 'Grounded SDK',
  log_replay: 'Log replay',
  telemetry_task: 'Telemetry task',
  custom: 'Custom',
};

/** Built-in 6-task Enterprise Starter Kit defaults mirroring the backend starter kit. */
export const STARTER_KIT_FALLBACK_CASES: readonly CreateEvalCaseInput[] = [
  {
    caseId: 'starter-api-pagination-auth',
    title: 'API Bug Fix — Cursor Pagination & Tenant Filter',
    category: 'bug_fix',
    language: 'typescript',
    executionMode: 'agent_workspace',
    promptText:
      'Fix listTenantProjects in src/pagination.ts to enforce tenant filtering, deterministic ordering, clamped limits (1–100), non-duplicating cursor slicing, and exact hasMore/nextCursor semantics.',
    workspaceFiles: [
      { path: 'package.json', content: '{\n  "name": "starter-api-pagination-auth",\n  "version": "1.0.0",\n  "dependencies": {}\n}\n' },
      {
        path: 'src/pagination.ts',
        content:
          'export interface RecordItem { id: string; tenantId: string; createdAt: string; }\nexport function listTenantProjects(records: RecordItem[], query: { tenantId: string; cursor?: string | null; limit?: number }) {\n  const limit = query.limit ?? 20;\n  return { items: records.slice(0, limit), nextCursor: null, hasMore: false };\n}\n',
      },
    ],
    testCode:
      'const mod = require("./src/pagination");\nif (typeof mod.listTenantProjects !== "function") throw new Error("Missing export");\nconst page = mod.listTenantProjects([{ id: "a", tenantId: "t1", createdAt: "2026-01-01" }, { id: "b", tenantId: "t2", createdAt: "2026-01-02" }], { tenantId: "t1", limit: 10 });\nif (page.items.length !== 1 || page.items[0].tenantId !== "t1") throw new Error("Tenant isolation failed");\n',
    allowedPackages: [],
    expectedTools: ['list_files', 'read_file', 'edit_file', 'run_tests'],
    baseline: null,
    sortOrder: 0,
  },
  {
    caseId: 'starter-sql-query-budget',
    title: 'SQL & Schema Query Fix — Daily Cap Rollup',
    category: 'sql_schema',
    language: 'typescript',
    executionMode: 'agent_workspace',
    promptText:
      'Fix buildDailyCapRollupQuery and evaluateDailyCapRollup in src/budgetQuery.ts using only declared schema columns (LEFT JOIN active business units, exclude internal check surfaces, parameterized $1/$2).',
    workspaceFiles: [
      { path: 'package.json', content: '{\n  "name": "starter-sql-query-budget",\n  "version": "1.0.0",\n  "dependencies": {}\n}\n' },
      {
        path: 'src/budgetQuery.ts',
        content:
          'export function buildDailyCapRollupQuery(): string {\n  return "SELECT bu_id, SUM(cost_micro_usd) FROM daily_spend_events GROUP BY bu_id";\n}\n',
      },
    ],
    testCode:
      'const mod = require("./src/budgetQuery");\nconst sql = mod.buildDailyCapRollupQuery();\nif (!/LEFT\\s+JOIN/i.test(sql) || !sql.includes("$1")) throw new Error("Expected parameterized LEFT JOIN");\n',
    allowedPackages: [],
    expectedTools: ['read_file', 'edit_file', 'run_tests'],
    baseline: null,
    sortOrder: 1,
  },
  {
    caseId: 'starter-unit-test-billing',
    title: 'Unit Test Authoring — Micro-USD Proration',
    category: 'unit_testing',
    language: 'typescript',
    executionMode: 'agent_workspace',
    promptText:
      'Fix UTC leap-year month lengths and integer micro-USD proration/refund clamping in src/billing.ts and add at least 4 edge-case unit tests.',
    workspaceFiles: [
      { path: 'package.json', content: '{\n  "name": "starter-unit-test-billing",\n  "version": "1.0.0",\n  "dependencies": {}\n}\n' },
      {
        path: 'src/billing.ts',
        content:
          'export function daysInUtcMonth(_year: number, _month: number): number { return 30; }\nexport function prorateMonthlySeatMicroUsd(price: number, active: number, total: number): number { return (price * active) / total; }\n',
      },
    ],
    testCode:
      'const mod = require("./src/billing");\nif (mod.daysInUtcMonth(2024, 2) !== 29) throw new Error("Leap year February failed");\n',
    allowedPackages: [],
    expectedTools: ['read_file', 'edit_file', 'run_tests'],
    baseline: null,
    sortOrder: 2,
  },
  {
    caseId: 'starter-multi-file-refactor',
    title: 'Multi-File Refactor — Shared Retry Policy',
    category: 'refactor',
    language: 'typescript',
    executionMode: 'agent_workspace',
    promptText:
      'Implement exponential backoff with bounded jitter in src/retry.ts and refactor billing and directory clients to delegate retries on 429/5xx without retrying 4xx.',
    workspaceFiles: [
      { path: 'package.json', content: '{\n  "name": "starter-multi-file-refactor",\n  "version": "1.0.0",\n  "dependencies": {}\n}\n' },
      {
        path: 'src/retry.ts',
        content:
          'export function computeBackoffDelayMs(attempt: number, baseMs: number, maxMs: number): number { return baseMs; }\n',
      },
    ],
    testCode:
      'const mod = require("./src/retry");\nif (mod.computeBackoffDelayMs(2, 100, 1000) < 400) throw new Error("Backoff did not grow exponentially");\n',
    allowedPackages: [],
    expectedTools: ['list_files', 'read_file', 'edit_file', 'run_tests'],
    baseline: null,
    sortOrder: 3,
  },
  {
    caseId: 'starter-security-patch',
    title: 'Security Patch — SSRF & Path Traversal Guard',
    category: 'security',
    language: 'typescript',
    executionMode: 'agent_workspace',
    promptText:
      'Harden validateOutboundWebhookUrl (HTTPS only, block metadata/localhost/RFC1918/IPv6 loopback) and validateArtifactRelativePath (reject .., %2e%2e, absolute/UNC paths) with zero external packages.',
    workspaceFiles: [
      { path: 'package.json', content: '{\n  "name": "starter-security-patch",\n  "version": "1.0.0",\n  "dependencies": {}\n}\n' },
      {
        path: 'src/urlGuard.ts',
        content:
          'export function validateOutboundWebhookUrl(raw: string): { ok: boolean } { return { ok: raw.startsWith("http") }; }\nexport function validateArtifactRelativePath(raw: string): { ok: boolean } { return { ok: raw.length > 0 }; }\n',
      },
    ],
    testCode:
      'const mod = require("./src/urlGuard");\nif (mod.validateOutboundWebhookUrl("http://169.254.169.254/latest").ok) throw new Error("Metadata IP was allowed");\n',
    allowedPackages: [],
    expectedTools: ['read_file', 'edit_file', 'run_tests'],
    baseline: null,
    sortOrder: 4,
  },
  {
    caseId: 'starter-grounded-sdk',
    title: 'Grounded SDK Task — Internal Policy Client',
    category: 'grounded_sdk',
    language: 'typescript',
    executionMode: 'agent_workspace',
    promptText:
      'Implement evaluateRequestAdmission in src/service.ts strictly using the declared internal SDK methods without inventing SDK methods or importing external packages.',
    workspaceFiles: [
      { path: 'package.json', content: '{\n  "name": "starter-grounded-sdk",\n  "version": "1.0.0",\n  "dependencies": {}\n}\n' },
      {
        path: 'src/service.ts',
        content:
          'export async function evaluateRequestAdmission(input: { suspended?: boolean }) { return { decision: "allow" }; }\n',
      },
    ],
    testCode:
      'const mod = require("./src/service");\nmod.evaluateRequestAdmission({ suspended: true }).then((r) => { if (r.decision !== "block") throw new Error("Suspended account must block"); });\n',
    allowedPackages: [],
    expectedTools: ['read_file', 'edit_file', 'run_tests'],
    baseline: null,
    sortOrder: 5,
  },
];

function toEditableCases(
  cases: readonly CreateEvalCaseInput[],
  selected = true,
): EditableCaseDraft[] {
  return cases.map((c, idx) => ({
    ...c,
    localId: c.caseId ?? `case-${idx}-${Date.now()}`,
    selected,
    validation: null,
    validating: false,
    expanded: false,
  }));
}

/** Estimates run USD cost from selected catalog model rates, case count, turns, and judge mode. */
export function estimateEvalRunCostUsd(
  casesCount: number,
  selectedModels: readonly ModelCatalogEntry[],
  maxTurns: number,
  judgeMode: EvalJudgeMode,
  judgeModel: ModelCatalogEntry | null,
): number {
  if (casesCount <= 0 || selectedModels.length === 0) return 0;
  const avgTurns = Math.min(maxTurns, 3.2);
  const estInputTokensPerTrial = 2400 * avgTurns;
  const estOutputTokensPerTrial = 750 * avgTurns;

  let total = 0;
  for (const m of selectedModels) {
    const perTrial =
      (estInputTokensPerTrial * m.inputUsdPer1m + estOutputTokensPerTrial * m.outputUsdPer1m) /
      1_000_000;
    total += perTrial * casesCount;
  }

  if (judgeMode === 'expert_blind' && judgeModel) {
    const judgeInputPerCase = 4200 * selectedModels.length;
    const judgeOutputPerCase = 900;
    const judgePerCase =
      (judgeInputPerCase * judgeModel.inputUsdPer1m +
        judgeOutputPerCase * judgeModel.outputUsdPer1m) /
      1_000_000;
    total += judgePerCase * casesCount;
  }

  return Number(Math.max(0.001, total).toFixed(4));
}

function fmtUsdCompact(usd: number): string {
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return formatCurrency(usd, Number.isInteger(usd) ? 0 : 2);
}

/**
 * Two-step slide-over launcher for Coding Agent Evaluations:
 * Step 1: Choose source (Developer logs: telemetry synthesis or audited redacted SOC replay vs. Scratch + Starter Kit + Expert Drafter + $0 Harness Validator)
 * Step 2: Pick 2–5 newest-first models, Blind Expert Coding Agent vs. Deterministic ($0) judge, configurable spend cap, and sequential live step execution.
 */
export function EvalRunLauncherDrawer({
  open,
  onClose,
  overview,
  catalogModels,
  initialSourceMode = 'scratch',
  initialStep = 1,
  initialSuiteId = null,
  initialLogSubMode = 'logs_telemetry',
  initialLogCandidates,
  onRunCreatedOrUpdated,
  onSuiteSaved,
}: EvalRunLauncherDrawerProps) {
  const { pushToast } = useToast();

  const starterSuite = useMemo(
    () =>
      overview.suites.find(
        (s) =>
          s.suiteId === 'starter-kit' ||
          s.suiteId.includes('starter') ||
          (s.sourceMode === 'scratch' && (s.cases?.length ?? s.caseCount ?? 0) >= 6),
      ) ?? null,
    [overview.suites],
  );

  const selectableModels = useMemo(() => {
    const sourceModels =
      catalogModels.length > 0 ? catalogModels : (overview.activeModels ?? []);
    const eligible = sourceModels.filter((m) => isModelSelectableForRouting(m));
    const pool = eligible.length > 0 ? eligible : sourceModels.filter((m) => m.enabled);
    return [...pool].sort(compareModelsNewestFirst);
  }, [catalogModels, overview.activeModels]);

  const topJudgeModelId = useMemo(() => {
    if (
      overview.defaultJudgeModelId &&
      selectableModels.some((m) => m.modelId === overview.defaultJudgeModelId)
    ) {
      return overview.defaultJudgeModelId;
    }
    const frontierOrPro = selectableModels.find(
      (m) => m.tier === 'frontier' || m.tier === 'pro',
    );
    return frontierOrPro?.modelId ?? selectableModels[0]?.modelId ?? '';
  }, [selectableModels, overview.defaultJudgeModelId]);

  const hardCapUsd = overview.evalHardMaxBudgetUsd || EVAL_HARD_MAX_BUDGET_USD;
  const defaultBudgetUsd = Math.min(
    hardCapUsd,
    overview.evalDefaultMaxBudgetUsd || EVAL_DEFAULT_MAX_BUDGET_USD,
  );

  const [step, setStep] = useState<1 | 2 | 'running'>(initialStep);
  const [sourceMode, setSourceMode] = useState<'logs' | 'scratch'>(initialSourceMode);
  const [logSubMode, setLogSubMode] = useState<'logs_telemetry' | 'logs_soc'>(initialLogSubMode);
  const [suiteName, setSuiteName] = useState('Enterprise coding benchmark');
  const [reusableSuiteId, setReusableSuiteId] = useState<string | null>(initialSuiteId);
  const [containsSocPrompt, setContainsSocPrompt] = useState(false);

  // Scratch & synthesized tasks
  const [cases, setCases] = useState<EditableCaseDraft[]>(() => {
    if (initialSuiteId) {
      const found = overview.suites.find((s) => s.suiteId === initialSuiteId);
      if (found?.cases?.length) return toEditableCases(found.cases, true);
    }
    if (overview.starterKitCases?.length) {
      return toEditableCases(overview.starterKitCases, true);
    }
    if (starterSuite?.cases?.length) return toEditableCases(starterSuite.cases, true);
    return toEditableCases(STARTER_KIT_FALLBACK_CASES, true);
  });

  // Expert task drafter state
  const [draftOpen, setDraftOpen] = useState(false);
  const [draftGoal, setDraftGoal] = useState('');
  const [draftLanguage, setDraftLanguage] = useState('typescript');
  const [drafting, setDrafting] = useState(false);

  // Option 1: developer log browser state
  const [logCandidates, setLogCandidates] = useState<EvalLogCandidate[]>(
    () => [...(initialLogCandidates ?? [])],
  );
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<string[]>([]);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [logWorkflow, setLogWorkflow] = useState('');
  const [logLanguage, setLogLanguage] = useState('');
  const [logOnlyErrors, setLogOnlyErrors] = useState(false);
  const [socAccessReason, setSocAccessReason] = useState('');
  const [synthesizingLogs, setSynthesizingLogs] = useState(false);

  // Step 2: models, judge & spend cap
  const [selectedModelIds, setSelectedModelIds] = useState<string[]>(() =>
    selectableModels.slice(0, Math.min(3, selectableModels.length)).map((m) => m.modelId),
  );
  const [judgeMode, setJudgeMode] = useState<EvalJudgeMode>('expert_blind');
  const [judgeModelId, setJudgeModelId] = useState<string>(topJudgeModelId);
  const [maxBudgetUsd, setMaxBudgetUsd] = useState<number>(defaultBudgetUsd);
  const [maxTurns, setMaxTurns] = useState<number>(6);
  const [ackExternalEgress, setAckExternalEgress] = useState(false);

  // Live execution state
  const [launching, setLaunching] = useState(false);
  const [liveRun, setLiveRun] = useState<EvalRunDetail | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [canceling, setCanceling] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const cancelRequestedRef = useRef(false);

  // Reset source mode when reopened from an empty-state shortcut
  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      return;
    }
    setSourceMode(initialSourceMode);
    setStep(initialStep);
    setLiveError(null);
    if (initialSuiteId) {
      const matched = overview.suites.find((s) => s.suiteId === initialSuiteId);
      if (matched) {
        setSuiteName(matched.name);
        setReusableSuiteId(matched.suiteId);
        setContainsSocPrompt(matched.containsSocPrompt);
        if (matched.cases?.length) {
          setCases(toEditableCases(matched.cases, true));
        }
      }
    }
  }, [open, initialSourceMode, initialStep, initialSuiteId, overview.suites]);

  useEffect(() => {
    if (selectedModelIds.length === 0 && selectableModels.length > 0) {
      setSelectedModelIds(
        selectableModels.slice(0, Math.min(3, selectableModels.length)).map((m) => m.modelId),
      );
    }
    if (!judgeModelId && topJudgeModelId) {
      setJudgeModelId(topJudgeModelId);
    }
  }, [selectableModels, selectedModelIds.length, judgeModelId, topJudgeModelId]);

  useEffect(() => {
    setMaxBudgetUsd((prev) => Math.min(hardCapUsd, prev > 0 ? prev : defaultBudgetUsd));
  }, [hardCapUsd, defaultBudgetUsd]);

  const socReplayAvailable =
    overview.socReplayAvailable ?? Boolean(overview.socEnabled && overview.canUseSocLogs);

  const loadCandidates = useCallback(
    async (modeOverride?: 'logs_telemetry' | 'logs_soc') => {
      const targetSource = modeOverride ?? logSubMode;
      if (targetSource === 'logs_soc' && socAccessReason.trim().length < 6) {
        setLogsError('Enter a brief access reason (at least 6 characters) to load redacted prompt logs.');
        return;
      }
      setLoadingLogs(true);
      setLogsError(null);
      try {
        const res = await getEvalLogCandidates(
          {
            source: targetSource,
            workflow: logWorkflow || undefined,
            language: logLanguage || undefined,
            onlyErrors: logOnlyErrors,
            limit: 20,
          },
          {
            accessReason: targetSource === 'logs_soc' ? socAccessReason.trim() : undefined,
          },
        );
        setLogCandidates(res.candidates);
        setSelectedCandidateIds(res.candidates.slice(0, 3).map((c) => c.candidateId));
      } catch (err) {
        setLogsError(err instanceof Error ? err.message : 'Could not load developer log candidates.');
      } finally {
        setLoadingLogs(false);
      }
    },
    [logSubMode, logWorkflow, logLanguage, logOnlyErrors, socAccessReason],
  );

  // Auto-load telemetry candidates when switching to logs_telemetry (zero prompt access)
  useEffect(() => {
    if (!open || sourceMode !== 'logs' || logSubMode !== 'logs_telemetry') return;
    if (initialLogCandidates && initialLogCandidates.length > 0) return;
    if (logCandidates.length > 0) return;
    void loadCandidates('logs_telemetry');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sourceMode, logSubMode]);

  const selectedCases = useMemo(() => cases.filter((c) => c.selected), [cases]);
  const selectedModels = useMemo(
    () => selectableModels.filter((m) => selectedModelIds.includes(m.modelId)),
    [selectableModels, selectedModelIds],
  );
  const selectedJudgeModel = useMemo(
    () => selectableModels.find((m) => m.modelId === judgeModelId) ?? null,
    [selectableModels, judgeModelId],
  );

  const hasExternalEgressModel = useMemo(
    () => selectedModels.some((m) => egressOf(m) === 'external_egress'),
    [selectedModels],
  );
  const needsSocEgressAck = containsSocPrompt && hasExternalEgressModel;

  const estimatedCostUsd = useMemo(
    () =>
      estimateEvalRunCostUsd(
        selectedCases.length,
        selectedModels,
        maxTurns,
        judgeMode,
        selectedJudgeModel,
      ),
    [selectedCases.length, selectedModels, maxTurns, judgeMode, selectedJudgeModel],
  );

  const budgetPresets = useMemo(
    () => QUICK_BUDGET_PRESETS.filter((v) => v <= hardCapUsd),
    [hardCapUsd],
  );

  function toggleModel(modelId: string) {
    setSelectedModelIds((prev) => {
      if (prev.includes(modelId)) {
        return prev.filter((id) => id !== modelId);
      }
      if (prev.length >= 5) {
        pushToast({
          variant: 'warning',
          title: 'Maximum 5 models per run',
          description: 'Deselect one model before adding another to keep charts crisp.',
        });
        return prev;
      }
      return [...prev, modelId];
    });
  }

  function toggleCase(localId: string) {
    setReusableSuiteId(null);
    setCases((prev) =>
      prev.map((c) => (c.localId === localId ? { ...c, selected: !c.selected } : c)),
    );
  }

  function updateCaseField(localId: string, patch: Partial<EditableCaseDraft>) {
    setReusableSuiteId(null);
    setCases((prev) =>
      prev.map((c) => (c.localId === localId ? { ...c, ...patch, validation: null } : c)),
    );
  }

  function removeCase(localId: string) {
    setReusableSuiteId(null);
    setCases((prev) => prev.filter((c) => c.localId !== localId));
  }

  function handleAddCustomTask() {
    setReusableSuiteId(null);
    const id = `custom-${Date.now()}`;
    setCases((prev) => [
      ...prev,
      {
        localId: id,
        title: `Custom coding task ${prev.length + 1}`,
        category: 'custom',
        language: 'typescript',
        executionMode: 'agent_workspace',
        promptText: 'Implement the requested function in src/index.ts so all unit tests pass without external packages.',
        workspaceFiles: [
          {
            path: 'package.json',
            content: '{\n  "name": "custom-eval-task",\n  "version": "1.0.0",\n  "dependencies": {}\n}\n',
          },
          {
            path: 'src/index.ts',
            content: 'export function solve(input: string): string {\n  return input;\n}\n',
          },
        ],
        testCode:
          'const mod = require("./src/index");\nif (mod.solve("hello") !== "HELLO") throw new Error("Expected uppercase output");\n',
        allowedPackages: [],
        expectedTools: ['read_file', 'edit_file', 'run_tests'],
        baseline: null,
        selected: true,
        validation: null,
        validating: false,
        expanded: true,
      },
    ]);
  }

  async function handleDraftWithExpertAgent() {
    if (draftGoal.trim().length < 5) {
      pushToast({
        variant: 'warning',
        title: 'Describe the coding task first',
        description: 'Enter at least a short sentence describing what you want to test.',
      });
      return;
    }
    setDrafting(true);
    try {
      const res = await draftEvalTask({
        mode: 'scratch',
        goal: draftGoal.trim(),
        language: draftLanguage,
        category: 'custom',
        executionMode: 'agent_workspace',
        modelId: judgeModelId || topJudgeModelId || undefined,
      });
      setReusableSuiteId(null);
      setCases((prev) => [
        ...prev,
        {
          ...res.case,
          localId: res.case.caseId ?? `draft-${Date.now()}`,
          selected: true,
          validation: res.validation ?? null,
          validating: false,
          expanded: true,
        },
      ]);
      setDraftGoal('');
      setDraftOpen(false);
      pushToast({
        variant: 'success',
        title: 'Task drafted by Expert Agent',
        description: `Added "${res.case.title}". Run Validate harness ($0) to verify tests.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not draft task',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setDrafting(false);
    }
  }

  async function handleValidateHarness(localId: string) {
    const target = cases.find((c) => c.localId === localId);
    if (!target) return;
    setCases((prev) =>
      prev.map((c) => (c.localId === localId ? { ...c, validating: true } : c)),
    );
    try {
      const result = await validateEvalTask({
        title: target.title,
        language: target.language,
        executionMode: target.executionMode,
        workspaceFiles: target.workspaceFiles,
        testCode: target.testCode ?? null,
        allowedPackages: target.allowedPackages,
        schemaColumns: target.schemaColumns,
      });
      setCases((prev) =>
        prev.map((c) =>
          c.localId === localId ? { ...c, validating: false, validation: result } : c,
        ),
      );
    } catch (err) {
      setCases((prev) =>
        prev.map((c) => (c.localId === localId ? { ...c, validating: false } : c)),
      );
      pushToast({
        variant: 'error',
        title: 'Harness check failed',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    }
  }

  async function handleBuildTasksFromLogs() {
    const chosen = logCandidates.filter((c) => selectedCandidateIds.includes(c.candidateId));
    if (chosen.length === 0) {
      pushToast({
        variant: 'warning',
        title: 'Select at least one developer log',
        description: 'Check one or more real developer records before continuing.',
      });
      return;
    }

    if (logSubMode === 'logs_soc') {
      const replayCases: EditableCaseDraft[] = chosen.map((c, idx) => ({
        localId: `soc-${c.candidateId}`,
        title: c.suggestedTitle || `Redacted log replay ${idx + 1}`,
        category: 'log_replay',
        language: c.programmingLanguage || 'typescript',
        executionMode: 'single_shot',
        promptText:
          c.redactedPromptJson ||
          c.redactedPromptPreview ||
          `Replay coding request originally served by ${c.servedModel}.`,
        workspaceFiles: [],
        testCode: null,
        allowedPackages: [],
        expectedTools: c.toolSequence ?? [],
        baseline: {
          requestId: c.requestId ?? null,
          modelId: c.servedModel,
          inputTokens: c.inputTokens,
          cachedTokens: c.cachedTokens,
          outputTokens: c.outputTokens,
          thinkingTokens: c.thinkingTokens,
          costUsd: c.costUsd,
          latencyMs: c.latencyMs,
          workflowType: c.workflowType ?? null,
          programmingLanguage: c.programmingLanguage ?? null,
          toolSequence: c.toolSequence ?? [],
        },
        selected: true,
        validation: null,
        validating: false,
        expanded: false,
      }));
      setCases(replayCases);
      setContainsSocPrompt(true);
      setReusableSuiteId(null);
      setSuiteName(`Redacted log replay (${chosen.length} prompts)`);
      pushToast({
        variant: 'success',
        title: `${pluralize(replayCases.length, 'replay prompt')} staged`,
        description: 'Original production model cost and latency captured as baseline.',
      });
      return;
    }

    // Telemetry task synthesis (metadata only)
    setSynthesizingLogs(true);
    try {
      const synthesized: EditableCaseDraft[] = [];
      for (const candidate of chosen) {
        const goal = `Create a realistic self-contained ${candidate.programmingLanguage || 'typescript'} coding task matching a ${candidate.workflowType || 'ide'} session${candidate.repoSlug ? ` in ${candidate.repoSlug}` : ''} using tools [${(candidate.toolSequence ?? []).slice(0, 6).join(', ') || 'read_file, edit_file, run_tests'}].`;
        const res = await draftEvalTask({
          mode: 'logs_telemetry',
          goal,
          language: candidate.programmingLanguage || 'typescript',
          category: 'telemetry_task',
          executionMode: 'agent_workspace',
          modelId: judgeModelId || topJudgeModelId || undefined,
          telemetryProfile: {
            workflowType: candidate.workflowType,
            programmingLanguage: candidate.programmingLanguage,
            repoSlug: candidate.repoSlug,
            toolSequence: candidate.toolSequence,
            avgInputTokens: candidate.inputTokens,
            errorHotspots: candidate.errorCode ? [candidate.errorCode] : [],
          },
        });
        synthesized.push({
          ...res.case,
          category: 'telemetry_task',
          localId: `tel-${candidate.candidateId}`,
          baseline: {
            requestId: candidate.requestId ?? null,
            modelId: candidate.servedModel,
            inputTokens: candidate.inputTokens,
            cachedTokens: candidate.cachedTokens,
            outputTokens: candidate.outputTokens,
            thinkingTokens: candidate.thinkingTokens,
            costUsd: candidate.costUsd,
            latencyMs: candidate.latencyMs,
            workflowType: candidate.workflowType ?? null,
            programmingLanguage: candidate.programmingLanguage ?? null,
            toolSequence: candidate.toolSequence ?? [],
          },
          selected: true,
          validation: res.validation ?? null,
          validating: false,
          expanded: false,
        });
      }
      setCases(synthesized);
      setContainsSocPrompt(false);
      setReusableSuiteId(null);
      setSuiteName(`Telemetry benchmark (${synthesized.length} tasks)`);
      pushToast({
        variant: 'success',
        title: `Synthesized ${pluralize(synthesized.length, 'coding task')}`,
        description: 'Review tasks below or run Validate harness ($0) before launching.',
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not synthesize coding tasks',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setSynthesizingLogs(false);
    }
  }

  function handleLoadSavedSuite(suiteId: string) {
    const matched = overview.suites.find((s) => s.suiteId === suiteId);
    if (!matched) return;
    setSuiteName(matched.name);
    setReusableSuiteId(matched.suiteId);
    setContainsSocPrompt(matched.containsSocPrompt);
    if (matched.cases?.length) {
      setCases(toEditableCases(matched.cases, true));
    }
  }

  async function handleLaunchEvaluation() {
    if (!overview.gatewayLive) return;
    if (selectedCases.length === 0) {
      pushToast({
        variant: 'warning',
        title: 'Select at least one task',
        description: 'Return to Step 1 and pick at least one evaluation task.',
      });
      return;
    }
    if (selectedModelIds.length < 2) {
      pushToast({
        variant: 'warning',
        title: 'Select at least 2 models',
        description: 'Choose between 2 and 5 active models to compare side by side.',
      });
      return;
    }
    if (needsSocEgressAck && !ackExternalEgress) {
      pushToast({
        variant: 'warning',
        title: 'Confirm external egress warning',
        description: 'Acknowledge external model egress or switch to GCP perimeter models.',
      });
      return;
    }

    setLaunching(true);
    setLiveError(null);
    cancelRequestedRef.current = false;

    try {
      let targetSuiteId = reusableSuiteId;
      if (!targetSuiteId) {
        const resolvedSourceMode =
          sourceMode === 'logs'
            ? containsSocPrompt
              ? 'logs_soc'
              : 'logs_telemetry'
            : 'scratch';
        const createdSuite = await createEvalSuite(
          {
            name: suiteName.trim() || 'Coding evaluation suite',
            description:
              resolvedSourceMode === 'logs_soc'
                ? 'Audited redacted prompt replay suite'
                : resolvedSourceMode === 'logs_telemetry'
                  ? 'Synthesized from developer activity metadata'
                  : 'Built-in coding evaluation suite',
            sourceMode: resolvedSourceMode,
            containsSocPrompt,
            sourceBuId: null,
            expiresAt: null,
            cases: selectedCases.map((c, idx) => ({
              title: c.title,
              category: c.category,
              language: c.language,
              executionMode: c.executionMode,
              promptText: c.promptText,
              workspaceFiles: c.workspaceFiles,
              testCode: c.testCode ?? null,
              allowedPackages: c.allowedPackages,
              expectedTools: c.expectedTools,
              schemaColumns: c.schemaColumns,
              baseline: c.baseline ?? null,
              sortOrder: idx,
            })),
          },
          {
            accessReason: containsSocPrompt ? socAccessReason.trim() : undefined,
          },
        );
        targetSuiteId = createdSuite.suiteId;
        setReusableSuiteId(createdSuite.suiteId);
        onSuiteSaved?.(createdSuite);
      }

      const clampedBudget = Math.max(0.1, Math.min(hardCapUsd, maxBudgetUsd));
      const createdRun = await createEvalRun({
        suiteId: targetSuiteId,
        targetModels: selectedModelIds,
        judgeMode,
        judgeModelId: judgeMode === 'expert_blind' ? judgeModelId || topJudgeModelId || null : null,
        maxTurns: Math.max(1, Math.min(8, maxTurns)),
        maxBudgetUsd: clampedBudget,
        acknowledgeExternalEgress: needsSocEgressAck ? ackExternalEgress : undefined,
      });

      setLiveRun(createdRun);
      setStep('running');
      onRunCreatedOrUpdated(createdRun);

      // Drive Cloud Run-safe sequential /step calls until terminal state or cancel
      const controller = new AbortController();
      abortRef.current = controller;

      let currentDetail: EvalRunDetail = createdRun;
      let guardIterations = 0;
      while (
        isEvalRunActive(currentDetail.status) &&
        !cancelRequestedRef.current &&
        !controller.signal.aborted &&
        guardIterations < 120
      ) {
        guardIterations += 1;
        const stepRes = await stepEvalRun(
          currentDetail.runId,
          { maxTrialsPerStep: 2 },
          controller.signal,
        );
        if (stepRes.detail) {
          currentDetail = stepRes.detail;
        } else {
          currentDetail = await getEvalRunDetail(currentDetail.runId, controller.signal);
        }
        setLiveRun(currentDetail);
        onRunCreatedOrUpdated(currentDetail);
        if (stepRes.done || !isEvalRunActive(currentDetail.status)) {
          break;
        }
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        const message = err instanceof Error ? err.message : 'Evaluation run failed.';
        setLiveError(message);
        pushToast({
          variant: 'error',
          title: 'Evaluation run interrupted',
          description: message,
        });
      }
    } finally {
      setLaunching(false);
    }
  }

  async function handleCancelLiveRun() {
    if (!liveRun) return;
    cancelRequestedRef.current = true;
    abortRef.current?.abort();
    setCanceling(true);
    try {
      await cancelEvalRun(liveRun.runId, 'Canceled from launcher');
      const updated = await getEvalRunDetail(liveRun.runId);
      setLiveRun(updated);
      onRunCreatedOrUpdated(updated);
      pushToast({ variant: 'info', title: 'Evaluation run canceled' });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not cancel run',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setCanceling(false);
    }
  }

  const livePathSteps = useMemo<PathStep[]>(() => {
    if (!liveRun) return [];
    const trialsDone = liveRun.completedTrials >= liveRun.totalTrials && liveRun.totalTrials > 0;
    const isJudging = liveRun.status === 'judging';
    const isCompleted = liveRun.status === 'completed';
    const isFailed = liveRun.status === 'failed' || liveRun.status === 'canceled';
    return [
      {
        id: 'suite',
        icon: FileCode2,
        label: 'Suite ready',
        detail: `${pluralize(liveRun.cases?.length ?? selectedCases.length, 'task')}`,
        state: 'ok',
      },
      {
        id: 'trials',
        icon: Cpu,
        label: 'Gateway trials',
        detail: `${liveRun.completedTrials} / ${liveRun.totalTrials} complete`,
        state: isFailed ? 'attention' : trialsDone ? 'ok' : 'ok',
      },
      {
        id: 'judge',
        icon: Sparkles,
        label: liveRun.judgeMode === 'expert_blind' ? 'Expert audit' : 'Verifiers',
        detail:
          liveRun.judgeMode === 'expert_blind'
            ? isJudging
              ? 'Grading blindly'
              : isCompleted
                ? 'Scored'
                : 'Queued'
            : 'Deterministic ($0)',
        state: isCompleted || isJudging ? 'ok' : 'off',
      },
      {
        id: 'verdict',
        icon: CheckCircle2,
        label: 'Verdict',
        detail: isCompleted
          ? fmtUsdCompact(liveRun.totalCostUsd)
          : isFailed
            ? liveRun.status
            : 'Pending',
        state: isCompleted ? 'ok' : isFailed ? 'attention' : 'off',
      },
    ];
  }, [liveRun, selectedCases.length]);

  const footer =
    step === 1 ? (
      <>
        <span className="mr-auto text-small text-mid">
          <strong className="font-mono-tabular font-semibold text-ink">
            {selectedCases.length}
          </strong>{' '}
          {selectedCases.length === 1 ? 'task' : 'tasks'} selected
        </span>
        <button type="button" onClick={onClose} className="ledger-btn-secondary">
          Cancel
        </button>
        <button
          type="button"
          data-testid="btn-eval-next-step"
          disabled={selectedCases.length === 0}
          onClick={() => setStep(2)}
          className="ledger-btn-primary"
        >
          Next: Models & spend cap
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </button>
      </>
    ) : step === 2 ? (
      <>
        <button
          type="button"
          data-testid="btn-eval-prev-step"
          onClick={() => setStep(1)}
          className="ledger-btn-secondary mr-auto"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          Back to tasks
        </button>
        <button type="button" onClick={onClose} className="ledger-btn-secondary">
          Cancel
        </button>
        <button
          type="button"
          data-testid="btn-launch-eval-run"
          disabled={
            launching ||
            !overview.gatewayLive ||
            selectedModelIds.length < 2 ||
            selectedCases.length === 0 ||
            (needsSocEgressAck && !ackExternalEgress)
          }
          onClick={() => void handleLaunchEvaluation()}
          className="ledger-btn-primary"
        >
          {launching ? (
            <>
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              Starting…
            </>
          ) : (
            <>
              <Play className="size-3.5" aria-hidden="true" />
              Run evaluation
            </>
          )}
        </button>
      </>
    ) : (
      <>
        {liveRun && isEvalRunActive(liveRun.status) ? (
          <button
            type="button"
            data-testid="btn-cancel-live-run"
            disabled={canceling}
            onClick={() => void handleCancelLiveRun()}
            className="ledger-btn-secondary border-status-blocked-border text-bad hover:bg-bad-soft"
          >
            <Square className="size-3.5" aria-hidden="true" />
            {canceling ? 'Canceling…' : 'Cancel run'}
          </button>
        ) : null}
        <button
          type="button"
          data-testid="btn-close-live-run"
          onClick={onClose}
          className="ledger-btn-primary"
        >
          {liveRun && !isEvalRunActive(liveRun.status) ? 'View comparison results' : 'Continue in background'}
        </button>
      </>
    );

  return (
    <SlideOverDrawer
      open={open}
      onClose={onClose}
      title="New model evaluation"
      subtitle="Compare active models on cost per solved task, hallucinations, and verified code quality."
      widthClass="max-w-2xl"
      testId="eval-run-launcher-drawer"
      footer={footer}
    >
      <div className="space-y-5">
        {/* Step indicator */}
        <ol className="flex items-center gap-2 text-caption font-medium text-muted">
          <li
            className={cn(
              'flex items-center gap-1.5 rounded-full px-2.5 py-1',
              step === 1 ? 'bg-accent-subtle text-plot' : 'bg-well text-mid',
            )}
          >
            <span className="font-mono-tabular font-semibold">1</span>
            Evaluation source & tasks
          </li>
          <span aria-hidden="true" className="text-line-strong">
            /
          </span>
          <li
            className={cn(
              'flex items-center gap-1.5 rounded-full px-2.5 py-1',
              step === 2 ? 'bg-accent-subtle text-plot' : 'bg-well text-mid',
            )}
          >
            <span className="font-mono-tabular font-semibold">2</span>
            Models, Expert Judge & spend cap
          </li>
          {step === 'running' ? (
            <>
              <span aria-hidden="true" className="text-line-strong">
                /
              </span>
              <li className="flex items-center gap-1.5 rounded-full bg-accent-subtle px-2.5 py-1 text-plot">
                <span className="font-mono-tabular font-semibold">3</span>
                Live progress
              </li>
            </>
          ) : null}
        </ol>

        {/* STEP 1 */}
        {step === 1 ? (
          <div className="space-y-5" data-testid="eval-launcher-step-1">
            <div className="space-y-2">
              <p className="text-small font-semibold text-secondary-ink">
                Choose evaluation source
              </p>
              <Choices
                label="Evaluation source"
                value={sourceMode}
                onChange={(next) => {
                  setSourceMode(next);
                  if (next === 'scratch') {
                    setContainsSocPrompt(false);
                  }
                }}
                options={[
                  {
                    id: 'logs',
                    label: 'Start from developer logs',
                    detail: 'Synthesize realistic tasks from usage metadata or replay redacted prompts.',
                    icon: ScrollText,
                    testId: 'eval-choice-logs',
                  },
                  {
                    id: 'scratch',
                    label: 'Start from scratch with built-in tools',
                    detail: 'Use the 6-task Enterprise Starter Kit, draft tasks with Expert Agent, or add custom code checks.',
                    icon: FlaskConical,
                    badge: 'Starter kit',
                    testId: 'eval-choice-scratch',
                  },
                ]}
              />
            </div>

            {/* Suite name + quick load saved suite */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="ledger-label">Suite name</span>
                <input
                  type="text"
                  data-testid="eval-suite-name-input"
                  value={suiteName}
                  onChange={(e) => {
                    setSuiteName(e.target.value);
                    setReusableSuiteId(null);
                  }}
                  placeholder="e.g. Q4 backend coding benchmark"
                  className="ledger-input"
                />
              </label>
              {overview.suites.length > 0 ? (
                <label className="block space-y-1">
                  <span className="ledger-label">Load saved suite</span>
                  <select
                    data-testid="eval-saved-suite-select"
                    value={reusableSuiteId ?? ''}
                    onChange={(e) => e.target.value && handleLoadSavedSuite(e.target.value)}
                    className="ledger-input"
                  >
                    <option value="">Customize current tasks…</option>
                    {overview.suites.map((s) => (
                      <option key={s.suiteId} value={s.suiteId}>
                        {s.name} ({s.cases?.length ?? s.caseCount ?? 0} tasks)
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>

            {/* Option 1: Developer Logs browser */}
            {sourceMode === 'logs' ? (
              <div
                data-testid="eval-logs-panel"
                className="space-y-3.5 rounded-xl border border-line bg-paper p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Segmented
                    label="Developer log mode"
                    testId="eval-log-submode"
                    value={logSubMode}
                    onChange={(next) => {
                      setLogSubMode(next);
                      setLogCandidates([]);
                      setSelectedCandidateIds([]);
                      setLogsError(null);
                    }}
                    options={[
                      {
                        id: 'logs_telemetry',
                        label: 'Telemetry task synthesis',
                        testId: 'eval-submode-telemetry',
                      },
                      ...(socReplayAvailable
                        ? [
                            {
                              id: 'logs_soc' as const,
                              label: 'Redacted prompt replay (SOC)',
                              testId: 'eval-submode-soc',
                            },
                          ]
                        : []),
                    ]}
                  />
                  <button
                    type="button"
                    data-testid="btn-refresh-log-candidates"
                    disabled={loadingLogs}
                    onClick={() => void loadCandidates()}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    <RefreshCw
                      className={cn('size-3.5', loadingLogs && 'animate-spin')}
                      aria-hidden="true"
                    />
                    {logSubMode === 'logs_soc' ? 'Load redacted logs' : 'Refresh logs'}
                  </button>
                </div>

                {logSubMode === 'logs_soc' ? (
                  <div className="space-y-2 rounded-xl border border-status-alert-border bg-warn-soft/50 p-3">
                    <label className="block space-y-1">
                      <span className="text-caption font-semibold text-warn">
                        Access reason (required for redacted prompt audit)
                      </span>
                      <input
                        type="text"
                        data-testid="eval-soc-access-reason"
                        value={socAccessReason}
                        onChange={(e) => setSocAccessReason(e.target.value)}
                        placeholder="e.g. Benchmark Gemini Flash vs Pro on production TypeScript bug fixes"
                        className="ledger-input bg-card"
                      />
                    </label>
                    <p className="text-caption text-mid">
                      Every read is recorded in the security audit log. Stored prompt snapshots are
                      automatically purged during retention enforcement.
                    </p>
                  </div>
                ) : (
                  <p className="text-caption text-mid">
                    Uses activity metadata only (workflow, language, tool sequences, token bands, and
                    error hotspots) with zero access to developer prompt content.
                  </p>
                )}

                {/* Filters */}
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Filter by workflow"
                    value={logWorkflow}
                    onChange={(e) => setLogWorkflow(e.target.value)}
                    className="ledger-input !w-auto text-small"
                  >
                    <option value="">All workflows</option>
                    <option value="ide">IDE</option>
                    <option value="cli">CLI</option>
                    <option value="agent">Agent</option>
                  </select>
                  <select
                    aria-label="Filter by language"
                    value={logLanguage}
                    onChange={(e) => setLogLanguage(e.target.value)}
                    className="ledger-input !w-auto text-small"
                  >
                    <option value="">All languages</option>
                    <option value="typescript">TypeScript</option>
                    <option value="python">Python</option>
                    <option value="go">Go</option>
                    <option value="sql">SQL</option>
                  </select>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-small text-ink">
                    <input
                      type="checkbox"
                      checked={logOnlyErrors}
                      onChange={(e) => setLogOnlyErrors(e.target.checked)}
                      className="size-4 rounded accent-[var(--plot-fill)]"
                    />
                    Retry & error hotspots only
                  </label>
                </div>

                {logsError ? (
                  <Callout tone="warn" title="Could not load log candidates">
                    {logsError}
                  </Callout>
                ) : null}

                {loadingLogs ? (
                  <div className="flex items-center justify-center gap-2 py-6 text-small text-mid">
                    <Loader2 className="size-4 animate-spin text-plot" aria-hidden="true" />
                    Loading recent developer sessions…
                  </div>
                ) : logCandidates.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-line-strong bg-card px-4 py-5 text-center text-small text-muted">
                    {logSubMode === 'logs_soc'
                      ? 'Enter an access reason above and click Load redacted logs to browse candidates.'
                      : 'No matching developer log candidates found for the current filters.'}
                  </p>
                ) : (
                  <div className="max-h-60 space-y-2 overflow-y-auto pr-1">
                    {logCandidates.map((cand) => {
                      const checked = selectedCandidateIds.includes(cand.candidateId);
                      return (
                        <label
                          key={cand.candidateId}
                          data-testid={`eval-log-candidate-${cand.candidateId}`}
                          className={cn(
                            'flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors',
                            checked
                              ? 'border-plot bg-accent-subtle/60'
                              : 'border-line bg-card hover:border-line-strong',
                          )}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setSelectedCandidateIds((prev) =>
                                prev.includes(cand.candidateId)
                                  ? prev.filter((id) => id !== cand.candidateId)
                                  : [...prev, cand.candidateId],
                              )
                            }
                            className="mt-0.5 size-4 rounded accent-[var(--plot-fill)]"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-small font-semibold text-ink">
                                {cand.suggestedTitle}
                              </span>
                              <Chip tone="plain">{cand.servedModel}</Chip>
                              {cand.programmingLanguage ? (
                                <Chip tone="blue">{cand.programmingLanguage}</Chip>
                              ) : null}
                              {cand.errorCode ? (
                                <Chip tone="hot">{cand.errorCode}</Chip>
                              ) : null}
                            </div>
                            <p className="mt-1 font-mono-tabular text-caption text-muted">
                              {formatTokens(cand.inputTokens + cand.outputTokens)} tok ·{' '}
                              {fmtUsdCompact(cand.costUsd)} · {formatLatency(cand.latencyMs)}
                              {cand.toolSequence.length > 0
                                ? ` · ${cand.toolSequence.slice(0, 4).join(' → ')}`
                                : ''}
                            </p>
                            {cand.redactedPromptPreview ? (
                              <p className="mt-1 line-clamp-2 text-caption text-mid">
                                {cand.redactedPromptPreview}
                              </p>
                            ) : null}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
                  <span className="text-caption text-muted">
                    {pluralize(selectedCandidateIds.length, 'log record')} selected
                  </span>
                  <button
                    type="button"
                    data-testid={
                      logSubMode === 'logs_soc'
                        ? 'btn-add-soc-replay-tasks'
                        : 'btn-synthesize-log-tasks'
                    }
                    disabled={synthesizingLogs || selectedCandidateIds.length === 0}
                    onClick={() => void handleBuildTasksFromLogs()}
                    className="ledger-btn-primary ledger-btn-sm"
                  >
                    {synthesizingLogs ? (
                      <>
                        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                        Synthesizing…
                      </>
                    ) : logSubMode === 'logs_soc' ? (
                      <>
                        <ScrollText className="size-3.5" aria-hidden="true" />
                        Use selected prompts for replay
                      </>
                    ) : (
                      <>
                        <Wand2 className="size-3.5" aria-hidden="true" />
                        Synthesize coding tasks
                      </>
                    )}
                  </button>
                </div>
              </div>
            ) : null}

            {/* Option 2: Starter kit toolbar + Expert Task Drafter */}
            {sourceMode === 'scratch' ? (
              <div className="space-y-3" data-testid="eval-scratch-tools">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="btn-toggle-draft-expert"
                    onClick={() => setDraftOpen((v) => !v)}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    <Sparkles className="size-3.5 text-plot" aria-hidden="true" />
                    Draft task with Expert Agent
                  </button>
                  <button
                    type="button"
                    data-testid="btn-add-custom-task"
                    onClick={handleAddCustomTask}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    Add custom task
                  </button>
                  <button
                    type="button"
                    data-testid="btn-reset-starter-kit"
                    onClick={() => {
                      const src = overview.starterKitCases?.length
                        ? overview.starterKitCases
                        : starterSuite?.cases?.length
                          ? starterSuite.cases
                          : STARTER_KIT_FALLBACK_CASES;
                      setCases(toEditableCases(src, true));
                      setReusableSuiteId(
                        overview.starterKitCases?.length ? null : (starterSuite?.suiteId ?? null),
                      );
                      setSuiteName(starterSuite?.name ?? 'Enterprise Starter Kit');
                    }}
                    className="ml-auto text-caption font-medium text-plot hover:underline"
                  >
                    Reset 6-task starter kit
                  </button>
                </div>

                {draftOpen ? (
                  <div
                    data-testid="eval-draft-task-panel"
                    className="space-y-3 rounded-xl border border-accent-border bg-accent-subtle/40 p-3.5"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-small font-semibold text-secondary-ink">
                        Draft a task with the Expert Coding Agent
                      </span>
                      <select
                        aria-label="Draft task language"
                        value={draftLanguage}
                        onChange={(e) => setDraftLanguage(e.target.value)}
                        className="ledger-input !w-auto !py-1 text-caption"
                      >
                        <option value="typescript">TypeScript</option>
                        <option value="javascript">JavaScript</option>
                        <option value="sql">SQL</option>
                      </select>
                    </div>
                    <textarea
                      rows={3}
                      data-testid="eval-draft-goal-input"
                      value={draftGoal}
                      onChange={(e) => setDraftGoal(e.target.value)}
                      placeholder="Describe what you want to benchmark, e.g. Check whether models hallucinate deprecated SDK methods when writing rate-limit middleware."
                      className="ledger-input bg-card"
                    />
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setDraftOpen(false)}
                        className="ledger-btn-secondary ledger-btn-sm"
                      >
                        Close
                      </button>
                      <button
                        type="button"
                        data-testid="btn-draft-task-submit"
                        disabled={drafting || draftGoal.trim().length < 5}
                        onClick={() => void handleDraftWithExpertAgent()}
                        className="ledger-btn-primary ledger-btn-sm"
                      >
                        {drafting ? (
                          <>
                            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                            Drafting…
                          </>
                        ) : (
                          <>
                            <Wand2 className="size-3.5" aria-hidden="true" />
                            Generate workspace & tests
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Staged Evaluation Tasks List (shared across Scratch & Synthesized/Replay logs) */}
            <div className="space-y-2.5" data-testid="eval-task-list">
              <div className="flex items-center justify-between">
                <p className="text-small font-semibold text-secondary-ink">
                  Tasks in suite ({selectedCases.length} of {cases.length} active)
                </p>
                <span className="text-caption text-muted">
                  Validate harness checks compile & baseline tests locally at $0
                </span>
              </div>

              {cases.map((task, idx) => (
                <div
                  key={task.localId}
                  data-testid={`eval-task-card-${idx}`}
                  className={cn(
                    'rounded-xl border transition-colors',
                    task.selected ? 'border-line bg-card' : 'border-dashed border-line bg-well/40 opacity-75',
                  )}
                >
                  <div className="flex items-start gap-3 p-3">
                    <input
                      type="checkbox"
                      aria-label={`Include ${task.title}`}
                      checked={task.selected}
                      onChange={() => toggleCase(task.localId)}
                      className="mt-1 size-4 rounded accent-[var(--plot-fill)]"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-small font-semibold text-ink">{task.title}</span>
                        <Chip tone="plain">
                          {CATEGORY_LABELS[task.category ?? 'custom'] ?? task.category}
                        </Chip>
                        <Chip tone="blue">{task.language ?? 'typescript'}</Chip>
                        {task.executionMode === 'single_shot' ? (
                          <Chip tone="warn">Single-shot replay</Chip>
                        ) : (
                          <span className="text-caption text-muted">
                            {pluralize(task.workspaceFiles?.length ?? 0, 'file')}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 line-clamp-2 text-caption text-mid">{task.promptText}</p>

                      {/* Inline $0 validation result badges */}
                      {task.validation ? (
                        <div
                          data-testid={`eval-validation-result-${idx}`}
                          className="mt-2 flex flex-wrap items-center gap-1.5"
                        >
                          <Chip
                            tone={task.validation.compilePassed ? 'good' : 'bad'}
                            icon={task.validation.compilePassed ? CheckCircle2 : XCircle}
                          >
                            {task.validation.compilePassed ? 'Compiled' : 'Compile failed'}
                          </Chip>
                          {task.validation.baselineTestsTotal > 0 ? (
                            <Chip
                              tone={task.validation.baselineFailsAsExpected ? 'good' : 'warn'}
                            >
                              {task.validation.baselineFailsAsExpected
                                ? `Baseline fails as expected (${task.validation.baselineTestsPassed}/${task.validation.baselineTestsTotal})`
                                : `Baseline already passes (${task.validation.baselineTestsPassed}/${task.validation.baselineTestsTotal})`}
                            </Chip>
                          ) : null}
                          {task.validation.error ? (
                            <span className="text-caption text-bad">{task.validation.error}</span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {task.executionMode !== 'single_shot' ? (
                        <button
                          type="button"
                          data-testid={`btn-validate-harness-${idx}`}
                          disabled={task.validating}
                          onClick={() => void handleValidateHarness(task.localId)}
                          className="ledger-btn-secondary ledger-btn-sm whitespace-nowrap"
                        >
                          {task.validating ? (
                            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                          ) : (
                            <Wrench className="size-3 text-plot" aria-hidden="true" />
                          )}
                          Validate harness ($0)
                        </button>
                      ) : null}
                      <button
                        type="button"
                        aria-label={`Edit ${task.title}`}
                        onClick={() =>
                          setCases((prev) =>
                            prev.map((c) =>
                              c.localId === task.localId ? { ...c, expanded: !c.expanded } : c,
                            ),
                          )
                        }
                        className="grid size-8 place-items-center rounded-lg text-mid hover:bg-well hover:text-ink"
                      >
                        {task.expanded ? (
                          <ChevronUp className="size-4" aria-hidden="true" />
                        ) : (
                          <ChevronDown className="size-4" aria-hidden="true" />
                        )}
                      </button>
                      {cases.length > 1 ? (
                        <button
                          type="button"
                          aria-label={`Remove ${task.title}`}
                          onClick={() => removeCase(task.localId)}
                          className="grid size-8 place-items-center rounded-lg text-muted hover:bg-bad-soft hover:text-bad"
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {task.expanded ? (
                    <div className="space-y-3 border-t border-line bg-paper/70 p-3.5">
                      <label className="block space-y-1">
                        <span className="ledger-label">Task title</span>
                        <input
                          type="text"
                          value={task.title}
                          onChange={(e) => updateCaseField(task.localId, { title: e.target.value })}
                          className="ledger-input bg-card"
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="ledger-label">Prompt instructions</span>
                        <textarea
                          rows={3}
                          value={task.promptText}
                          onChange={(e) =>
                            updateCaseField(task.localId, { promptText: e.target.value })
                          }
                          className="ledger-input bg-card"
                        />
                      </label>
                      {task.executionMode !== 'single_shot' ? (
                        <label className="block space-y-1">
                          <span className="ledger-label">Unit test harness code (isolated worker)</span>
                          <textarea
                            rows={4}
                            value={task.testCode ?? ''}
                            onChange={(e) =>
                              updateCaseField(task.localId, { testCode: e.target.value })
                            }
                            className="ledger-input bg-card font-mono-tabular text-caption"
                          />
                        </label>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {/* STEP 2 */}
        {step === 2 ? (
          <div className="space-y-5" data-testid="eval-launcher-step-2">
            {!overview.gatewayLive ? (
              <Callout
                tone="warn"
                testId="eval-gateway-offline-callout"
                title="Live gateway is not connected"
              >
                You can still author evaluation suites and run $0 deterministic harness validation,
                while live model execution requires a connected gateway.
              </Callout>
            ) : null}

            {/* Candidate model picker (2-5 newest-first) */}
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-small font-semibold text-secondary-ink">
                    Candidate models to compare (2–5 active models)
                  </p>
                  <p className="text-caption text-muted">
                    Sorted newest-first from your active catalog.
                  </p>
                </div>
                <Chip tone={selectedModelIds.length >= 2 ? 'blue' : 'warn'}>
                  {selectedModelIds.length} / 5 selected
                </Chip>
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {selectableModels.map((m) => {
                  const selected = selectedModelIds.includes(m.modelId);
                  const external = egressOf(m) === 'external_egress';
                  return (
                    <button
                      key={m.modelId}
                      type="button"
                      data-testid={`eval-model-choice-${m.modelId}`}
                      aria-pressed={selected}
                      onClick={() => toggleModel(m.modelId)}
                      className={cn(
                        'flex items-center gap-2.5 rounded-xl border p-3 text-left transition-colors',
                        selected
                          ? 'border-plot bg-accent-subtle shadow-[inset_0_0_0_1px_var(--plot)]'
                          : 'border-line bg-card hover:border-line-strong hover:bg-row-hover',
                      )}
                    >
                      <VendorMark provider={m.provider} size={30} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-small font-semibold text-ink">
                          {m.displayName}
                        </p>
                        <p className="mt-0.5 flex flex-wrap items-center gap-1 text-caption text-muted">
                          <span>{formatProviderLabel(m.provider)}</span>
                          <span>·</span>
                          <span>{formatTierLabel(m.tier)}</span>
                          <span>·</span>
                          <span className="font-mono-tabular">
                            {shortRate(m.inputUsdPer1m)}/{shortRate(m.outputUsdPer1m)}
                          </span>
                        </p>
                        {external ? (
                          <span className="mt-0.5 inline-block text-caption font-medium text-warn">
                            External egress
                          </span>
                        ) : null}
                      </div>
                      <span
                        aria-hidden="true"
                        className={cn(
                          'grid size-5 shrink-0 place-items-center rounded-full border',
                          selected
                            ? 'border-plot-fill bg-plot-fill text-white'
                            : 'border-line-strong bg-card',
                        )}
                      >
                        {selected ? <Check className="size-3" strokeWidth={3} /> : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* External egress warning for SOC prompt replay */}
            {needsSocEgressAck ? (
              <Callout
                tone="warn"
                testId="eval-soc-external-egress-warning"
                title="Redacted prompts leave the GCP perimeter for external models"
              >
                <p className="text-small text-ink">
                  One or more selected models route outside the GCP perimeter. Verify your data
                  handling policy before replaying redacted prompts.
                </p>
                <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-small font-medium text-ink">
                  <input
                    type="checkbox"
                    data-testid="eval-ack-external-egress"
                    checked={ackExternalEgress}
                    onChange={(e) => setAckExternalEgress(e.target.checked)}
                    className="size-4 rounded accent-[var(--plot-fill)]"
                  />
                  I acknowledge external egress for this redacted replay run
                </label>
              </Callout>
            ) : null}

            {/* Expert Evaluator Mode */}
            <div className="space-y-2.5">
              <p className="text-small font-semibold text-secondary-ink">
                Code & hallucination evaluator
              </p>
              <Choices
                label="Evaluator mode"
                value={judgeMode}
                onChange={setJudgeMode}
                options={[
                  {
                    id: 'expert_blind',
                    label: 'Blind Expert Coding Agent',
                    detail: 'Anonymizes candidates, audits hallucinations, and writes the routing verdict.',
                    icon: Sparkles,
                    badge: 'Recommended',
                    testId: 'eval-judge-mode-expert',
                  },
                  {
                    id: 'deterministic_only',
                    label: 'Deterministic checks only ($0 judge)',
                    detail: 'TypeScript compiler, import/path verifier, and isolated worker unit tests only.',
                    icon: ShieldCheck,
                    testId: 'eval-judge-mode-deterministic',
                  },
                ]}
              />

              {judgeMode === 'expert_blind' ? (
                <label className="block space-y-1">
                  <span className="ledger-label">Expert evaluator model</span>
                  <select
                    data-testid="eval-judge-model-select"
                    value={judgeModelId}
                    onChange={(e) => setJudgeModelId(e.target.value)}
                    className="ledger-input"
                  >
                    {selectableModels.map((m) => (
                      <option key={m.modelId} value={m.modelId}>
                        {m.displayName} ({formatTierLabel(m.tier)} · {shortRate(m.inputUsdPer1m)}/{shortRate(m.outputUsdPer1m)} per 1M)
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>

            {/* Configurable spend cap + quick chips + max turns */}
            <div className="space-y-3 rounded-xl border border-line bg-paper p-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="ledger-label">
                    Run spend cap (USD, max {fmtUsdCompact(hardCapUsd)})
                  </span>
                  <span className="relative block">
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-small text-muted"
                    >
                      $
                    </span>
                    <input
                      id="eval-budget-cap-input"
                      data-testid="eval-budget-cap-input"
                      type="number"
                      min="0.1"
                      max={hardCapUsd}
                      step="0.5"
                      value={maxBudgetUsd}
                      onChange={(e) => {
                        const n = Number(e.target.value);
                        if (Number.isFinite(n)) {
                          setMaxBudgetUsd(Math.max(0.1, Math.min(hardCapUsd, n)));
                        }
                      }}
                      className="ledger-input bg-card pl-6 font-mono-tabular"
                    />
                  </span>
                </label>

                <label className="block space-y-1">
                  <span className="ledger-label">Max agent turns per task (1–8)</span>
                  <input
                    id="eval-max-turns-input"
                    data-testid="eval-max-turns-input"
                    type="number"
                    min="1"
                    max="8"
                    step="1"
                    value={maxTurns}
                    onChange={(e) => {
                      const n = Number(e.target.value);
                      if (Number.isFinite(n)) setMaxTurns(Math.max(1, Math.min(8, Math.round(n))));
                    }}
                    className="ledger-input bg-card font-mono-tabular"
                  />
                </label>
              </div>

              {/* Quick USD chips */}
              <div className="flex flex-wrap items-center gap-1.5" data-testid="eval-budget-presets">
                <span className="mr-1 text-caption text-muted">Quick cap:</span>
                {budgetPresets.map((preset) => {
                  const active = Math.abs(maxBudgetUsd - preset) < 0.001;
                  return (
                    <button
                      key={preset}
                      type="button"
                      data-testid={`eval-budget-preset-${preset}`}
                      onClick={() => setMaxBudgetUsd(preset)}
                      className={cn(
                        'rounded-full border px-2.5 py-0.5 font-mono-tabular text-caption font-semibold transition-colors',
                        active
                          ? 'border-plot bg-accent-subtle text-plot'
                          : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
                      )}
                    >
                      ${preset}
                    </button>
                  );
                })}
              </div>

              {/* Live estimated cost preview */}
              <div
                data-testid="eval-cost-estimate"
                className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-small"
              >
                <div>
                  <span className="font-medium text-ink">Estimated run cost</span>
                  <span className="ml-2 text-caption text-muted">
                    {selectedCases.length} tasks × {selectedModels.length} models ={' '}
                    {selectedCases.length * selectedModels.length} trials
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="font-mono-tabular font-semibold text-secondary-ink">
                    ~{fmtUsdCompact(estimatedCostUsd)}
                  </span>
                  {estimatedCostUsd > maxBudgetUsd ? (
                    <Chip tone="warn" icon={AlertTriangle}>
                      Above cap
                    </Chip>
                  ) : (
                    <Chip tone="good">Within {fmtUsdCompact(maxBudgetUsd)} cap</Chip>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {/* STEP 3: LIVE RUN PROGRESS */}
        {step === 'running' && liveRun ? (
          <div className="space-y-4" data-testid="eval-launcher-live-progress">
            <div className="rounded-xl border border-line bg-card p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-body font-semibold text-secondary-ink">
                    {liveRun.suite?.name ?? suiteName}
                  </p>
                  <p className="font-mono-tabular text-caption text-muted">
                    Run {liveRun.runId} · {liveRun.completedTrials} / {liveRun.totalTrials} trials ·{' '}
                    {fmtUsdCompact(liveRun.totalCostUsd)} / {fmtUsdCompact(liveRun.maxBudgetUsd)}
                  </p>
                </div>
                <Chip
                  tone={
                    liveRun.status === 'completed'
                      ? 'good'
                      : liveRun.status === 'failed' || liveRun.status === 'canceled'
                        ? 'bad'
                        : 'blue'
                  }
                >
                  {liveRun.status.charAt(0).toUpperCase() + liveRun.status.slice(1)}
                </Chip>
              </div>

              <RequestPath
                label="Evaluation run progress"
                steps={livePathSteps}
                live={isEvalRunActive(liveRun.status)}
                height={92}
              />

              {/* Spend progress bar */}
              <div className="mt-3 space-y-1">
                <div className="flex items-center justify-between text-caption text-mid">
                  <span>Spend cap usage</span>
                  <span className="font-mono-tabular font-semibold text-ink">
                    {fmtUsdCompact(liveRun.totalCostUsd)} of {fmtUsdCompact(liveRun.maxBudgetUsd)}
                  </span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-well">
                  <div
                    style={{
                      width: `${Math.min(100, liveRun.maxBudgetUsd > 0 ? (liveRun.totalCostUsd / liveRun.maxBudgetUsd) * 100 : 0)}%`,
                      background:
                        liveRun.totalCostUsd >= liveRun.maxBudgetUsd
                          ? 'var(--warn-fill)'
                          : 'var(--viz-1)',
                    }}
                    className="h-full rounded-full transition-[width] duration-300"
                  />
                </div>
              </div>
            </div>

            {liveError ? (
              <Callout tone="bad" title="Run step error" alert>
                {liveError}
              </Callout>
            ) : null}

            {/* Live trial status list */}
            {liveRun.trials.length > 0 ? (
              <div className="space-y-1.5">
                <p className="text-caption font-semibold text-mid">Trial status</p>
                <div className="max-h-60 divide-y divide-line overflow-y-auto rounded-xl border border-line bg-card">
                  {liveRun.trials.map((t) => {
                    const c = liveRun.cases.find((item) => item.caseId === t.caseId);
                    return (
                      <div
                        key={t.trialId}
                        className="flex items-center justify-between gap-2 px-3 py-2 text-small"
                      >
                        <div className="min-w-0">
                          <p className="truncate font-medium text-ink">
                            {c?.title ?? t.caseId}
                          </p>
                          <p className="text-caption text-muted">{t.modelId}</p>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <span className="font-mono-tabular text-caption text-mid">
                            {fmtUsdCompact(t.costUsd)}
                          </span>
                          <Chip
                            tone={
                              t.status === 'passed'
                                ? 'good'
                                : t.status === 'failed' || t.status === 'error'
                                  ? 'bad'
                                  : t.status === 'running'
                                    ? 'blue'
                                    : 'plain'
                            }
                          >
                            {t.status}
                          </Chip>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </SlideOverDrawer>
  );
}
