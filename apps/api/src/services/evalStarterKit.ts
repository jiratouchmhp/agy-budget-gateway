/**
 * Ready-made coding tasks, and the free check for tasks people write themselves.
 *
 * `evalTasks.json` is generated from `eval-runner/tasks` by
 * `scripts/build-eval-tasks.mjs`, which leaves out the reference solutions.
 */

import { z } from 'zod';
import {
  EvalGradingSchema,
  EvalJobTypeSchema,
  EvalTaskFileSchema,
  EvalTaskSetSchema,
  EvalTestRunnerSchema,
  EvalWorkspaceFileSchema,
  type CreateEvalCaseInput,
  type EvalWorkspaceFile,
  type ValidateEvalTaskInput,
  type ValidateEvalTaskResult,
} from '@agy/shared';
import evalTasks from './evalTasks.json' with { type: 'json' };
import { runDeterministicVerification } from './evalVerifiers.js';

export const STARTER_SUITE_NAME = 'Coding tasks 2';

const EvalTaskSchema = z.object({
  taskId: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  jobType: EvalJobTypeSchema,
  language: z.string().min(1).max(32),
  testRunner: EvalTestRunnerSchema,
  prompt: z.string().min(1).max(100_000),
  files: z.array(EvalWorkspaceFileSchema).max(64),
  hiddenTests: z.array(EvalTaskFileSchema).min(1).max(64),
  taskSet: EvalTaskSetSchema.default('full'),
  grading: EvalGradingSchema,
});

export type StarterTask = CreateEvalCaseInput & { caseId: string };

export function parseStarterTasks(raw: unknown): StarterTask[] {
  return z
    .array(EvalTaskSchema)
    .max(50)
    .parse(raw)
    .map((task, index) => ({
      caseId: task.taskId,
      title: task.title,
      category: task.jobType,
      language: task.language,
      executionMode: 'agent_workspace',
      promptText: task.prompt,
      workspaceFiles: task.files,
      testCode: null,
      allowedPackages: [],
      expectedTools: [],
      baseline: null,
      sortOrder: index,
      hiddenTests: task.hiddenTests,
      testRunner: task.testRunner,
      taskSet: task.taskSet,
      grading: task.grading,
    }));
}

export const STARTER_TASKS: readonly StarterTask[] = parseStarterTasks(evalTasks);

/** What a browser may see: the number of hidden tests, never the tests. */
export function redactStarterTask({ hiddenTests, grading: _grading, ...task }: StarterTask): StarterTask {
  return { ...task, hiddenTestCount: hiddenTests?.length ?? 0 };
}

/**
 * Puts the hidden tests back on ready-made tasks that a browser sent without
 * them. The stored copy gets its own ID so several suites can hold the task.
 */
export function restoreStarterTests(
  cases: readonly CreateEvalCaseInput[],
  tasks: readonly StarterTask[] = STARTER_TASKS,
): CreateEvalCaseInput[] {
  return cases.map((input) => {
    const task = tasks.find((t) => t.caseId === input.caseId);
    if (!task) return input;
    const { caseId: _starterId, ...rest } = input;
    if (rest.hiddenTests?.length) return rest;
    return { ...rest, hiddenTests: task.hiddenTests, testRunner: task.testRunner, grading: task.grading };
  });
}

export interface TaskHarnessValidationResult extends ValidateEvalTaskResult {
  baselineCompiles: boolean;
  errors: string[];
}

// ---------------------------------------------------------------------------
// $0 Pre-Flight Task Harness Validator
// ---------------------------------------------------------------------------

/**
 * Runs Stage 1 deterministic verification locally ($0 LLM spend) on a draft
 * evaluation task to verify that:
 *   1. Baseline workspace files compile cleanly with zero static hallucinations.
 *   2. Deterministic unit tests execute cleanly in the isolated worker.
 *   3. At least one baseline test fails before any candidate model edits code.
 */
export async function validateTaskHarness(
  input: ValidateEvalTaskInput & {
    testFiles?: EvalWorkspaceFile[];
    supportFiles?: EvalWorkspaceFile[];
  },
): Promise<TaskHarnessValidationResult> {
  const warnings: string[] = [];
  const errors: string[] = [];

  const executionMode = input.executionMode ?? 'agent_workspace';
  const workspaceFiles = input.workspaceFiles ?? [];
  const testCode = input.testCode ?? null;
  const testFiles = input.testFiles ?? [];
  const hasTests = Boolean(testCode && testCode.trim()) || testFiles.length > 0;

  if (executionMode === 'agent_workspace' && workspaceFiles.length === 0) {
    errors.push('Workspace must contain at least one file for agent_workspace tasks.');
  }
  if (executionMode === 'agent_workspace' && !hasTests) {
    errors.push('Deterministic testCode is required for agent_workspace tasks.');
  }

  const verification = await runDeterministicVerification({
    workspaceFiles,
    initialFiles: workspaceFiles,
    testCode,
    testFiles,
    supportFiles: input.supportFiles,
    allowedPackages: input.allowedPackages ?? [],
    schemaColumns: input.schemaColumns,
  });

  if (!verification.compilePassed) {
    errors.push(
      `Baseline workspace failed TypeScript compilation (${verification.compileDiagnostics.length} error${verification.compileDiagnostics.length === 1 ? '' : 's'}).`,
    );
  }
  if (verification.testRunnerError) {
    errors.push(`Baseline test runner error: ${verification.testRunnerError}`);
  }
  if (verification.hallucinations.length > 0) {
    errors.push(
      `Baseline workspace has ${verification.hallucinations.length} static import, symbol, or schema issue(s); resolve before benchmarking models.`,
    );
  }
  if (executionMode === 'agent_workspace' && hasTests && verification.testsTotal === 0) {
    errors.push(
      'Test suite registered 0 tests. Register assertions using test(name, fn).',
    );
  }

  const baselineFailsAsExpected =
    verification.testsTotal > 0 && verification.testsPassed < verification.testsTotal;

  if (verification.testsTotal > 0 && verification.testsPassed === verification.testsTotal) {
    warnings.push(
      'All baseline tests already pass before any model edit. A benchmark task should fail at least one baseline test.',
    );
  }
  if (verification.testsTotal > 0 && verification.testsTotal < 3) {
    warnings.push(
      `Task defines only ${verification.testsTotal} test(s); consider adding edge-case checks for stronger signal.`,
    );
  }

  const valid =
    errors.length === 0 &&
    verification.compilePassed &&
    (executionMode === 'single_shot' || baselineFailsAsExpected);

  return {
    valid,
    baselineCompiles: verification.compilePassed,
    compilePassed: verification.compilePassed,
    compileDiagnostics: verification.compileDiagnostics,
    baselineTestsPassed: verification.testsPassed,
    baselineTestsTotal: verification.testsTotal,
    baselineFailsAsExpected,
    hallucinations: verification.hallucinations,
    durationMs: verification.durationMs,
    warnings,
    errors,
    error: errors.length > 0 ? errors.join(' ') : null,
  };
}
