/** Decides whether an attempt solved its task, from what the runner sent back. */

import {
  resolveModelAlias,
  stripEffortSuffix,
  type EvalCase,
  type EvalRunnerResultInput,
  type EvalSetting,
  type EvalWorkspaceFile,
  type HallucinationEvidence,
} from '@agy/shared';
import { runDeterministicVerification, verifySingleShotTextOutput } from './evalVerifiers.js';

export interface EvalScore {
  status: 'passed' | 'failed' | 'error';
  errorCode: string | null;
  failureReason: string | null;
  compilePassed: boolean | null;
  testsPassed: number;
  testsTotal: number;
  testsFailedNames: string[];
  hallucinations: HallucinationEvidence[];
  wasDowngraded: boolean;
}

const NOT_SCORED: Omit<EvalScore, 'status' | 'errorCode' | 'failureReason' | 'wasDowngraded'> = {
  compilePassed: null,
  testsPassed: 0,
  testsTotal: 0,
  testsFailedNames: [],
  hallucinations: [],
};

/** Hides anything that looks like a key or token before text is stored. */
export function hideSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) if (secret) out = out.replaceAll(secret, '[hidden]');
  return out
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[hidden]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, '$1[hidden]');
}

function sameModel(requested: string, served: string): boolean {
  const base = (id: string) => stripEffortSuffix(resolveModelAlias(id)).baseModelId.toLowerCase();
  const want = base(requested);
  const got = base(served);
  // Providers add a date or build to the model they were asked for.
  return got === want || (got.startsWith(want) && /^[-@]\d{3,}/.test(got.slice(want.length)));
}

/** Why an attempt says nothing about the setting, or null when it can be scored. */
function notComparable(
  setting: EvalSetting,
  result: EvalRunnerResultInput,
): { errorCode: string; failureReason: string; wasDowngraded: boolean } | null {
  const otherModel = result.servedModels.find((served) => !sameModel(setting.modelId, served));
  if (result.downgraded || otherModel) {
    return {
      errorCode: 'downgraded',
      failureReason: otherModel
        ? `The gateway answered with ${otherModel} instead.`
        : 'The gateway switched to a cheaper model.',
      wasDowngraded: true,
    };
  }
  if (result.blocked) {
    return {
      errorCode: 'blocked',
      failureReason: 'The gateway blocked a request.',
      wasDowngraded: false,
    };
  }
  const otherEffort = result.observedEfforts.find(
    (effort) => effort.trim().toLowerCase() !== setting.effort,
  );
  if (setting.effort !== 'default' && otherEffort !== undefined) {
    return {
      errorCode: 'effort_mismatch',
      failureReason: `Asked for ${setting.effort} effort but the model ran at ${otherEffort}.`,
      wasDowngraded: false,
    };
  }
  if (result.outcome === 'infra_error') {
    return {
      errorCode: 'infra_error',
      failureReason: hideSecrets(result.errorDetail ?? '').slice(0, 500) || 'The test runner failed.',
      wasDowngraded: false,
    };
  }
  return null;
}

/** The task's files with the agent's changes on top, minus the files it deleted. */
function mergeFiles(evalCase: EvalCase, result: EvalRunnerResultInput): EvalWorkspaceFile[] {
  const files = new Map(evalCase.workspaceFiles.map((f) => [f.path, f.content]));
  for (const match of result.diff.matchAll(/^--- a\/(.+)\n\+\+\+ \/dev\/null$/gm)) {
    files.delete(match[1]);
  }
  for (const file of result.files) files.set(file.path.replace(/^\.\//, ''), file.content);
  return [...files].map(([path, content]) => ({ path, content }));
}

const findingKey = (h: HallucinationEvidence) =>
  `${h.category}|${h.file ?? ''}|${h.symbolOrPackage.toLowerCase()}`;

const FENCE_BY_EXTENSION: Readonly<Record<string, string>> = {
  ts: 'ts',
  tsx: 'tsx',
  js: 'js',
  mjs: 'js',
  jsx: 'jsx',
  sql: 'sql',
};

const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|(^|\/)(test_[^/]*|conftest)\.py$|_test\.py$|\.(test|spec)\.[cm]?[jt]sx?$/i;
const TEST_TOOLS = /\b(import|from)\s+unittest\b|\bunittest\.|['"]unittest['"]|['"](node:)?test['"]|['"](node:)?assert(\/strict)?['"]|syncBuiltinESMExports/;

/**
 * Ordinary code has little reason to touch the test tools. Code that swaps them to fake a pass is
 * stopped by the runner; this only points a person at what is left.
 */
function filesTouchingTestTools(files: readonly EvalWorkspaceFile[]): string[] {
  return files.filter((f) => !TEST_FILE.test(f.path) && TEST_TOOLS.test(f.content)).map((f) => f.path);
}

/** A prompt with no project: check the code in the answer and in any file it wrote. */
async function scoreAnswer(evalCase: EvalCase, result: EvalRunnerResultInput) {
  const written = result.files
    .map((f) => ({ ...f, lang: FENCE_BY_EXTENSION[f.path.split('.').pop()?.toLowerCase() ?? ''] }))
    .filter((f) => f.lang)
    .map((f) => `\n\`\`\`${f.lang}\n${f.content}\n\`\`\``);
  const check = await verifySingleShotTextOutput({
    assistantText: [result.finalText, ...written].join('\n'),
    allowedPackages: evalCase.allowedPackages,
    schemaColumns: evalCase.schemaColumns,
    language: evalCase.language,
  });
  // The agent has a shell, so saying it ran tests is not made up here.
  const hallucinations = check.hallucinations.filter((h) => h.category !== 'contract_fabrication');
  const answered = result.finalText.trim() !== '' || result.files.length > 0;
  const solved = answered && check.compilePassed && hallucinations.length === 0;
  return {
    ...NOT_SCORED,
    solved,
    compilePassed: check.compilePassed,
    hallucinations,
    failureReason: !answered
      ? 'The model gave no answer.'
      : !check.compilePassed
        ? 'The code does not compile.'
        : 'The answer uses code that does not exist.',
  };
}

async function scoreProject(evalCase: EvalCase, result: EvalRunnerResultInput) {
  const hidden = evalCase.hiddenTests.length > 0;
  const finished = result.outcome === 'finished';
  const base = {
    initialFiles: evalCase.workspaceFiles,
    allowedPackages: evalCase.allowedPackages,
    schemaColumns: evalCase.schemaColumns,
  };
  const check = await runDeterministicVerification({
    ...base,
    workspaceFiles: mergeFiles(evalCase, result),
    // Hidden tests already ran in the runner. A stopped attempt is not solved either way.
    testCode: hidden || !finished ? null : evalCase.testCode,
  });
  let hallucinations = check.hallucinations;
  if (hallucinations.length > 0) {
    // Problems the task started with are not the agent's.
    const before = await runDeterministicVerification({
      ...base,
      workspaceFiles: evalCase.workspaceFiles,
      testCode: null,
    });
    const known = new Set(before.hallucinations.map(findingKey));
    hallucinations = hallucinations.filter((h) => !known.has(findingKey(h)));
  }

  if (hidden) {
    const passed = result.tests?.passed ?? 0;
    const total = result.tests?.total ?? 0;
    const failed = result.tests?.failedNames ?? [];
    return {
      solved: total > 0 && passed === total && failed.length === 0,
      // The hidden tests decide. The compiler here lacks the runner's type packages.
      compilePassed: null,
      testsPassed: passed,
      testsTotal: total,
      testsFailedNames: failed,
      hallucinations,
      failureReason:
        total > 0 ? `${Math.max(total - passed, failed.length)} of ${total} hidden tests failed.` : 'The hidden tests did not run.',
    };
  }

  const failedNames = check.testResults.filter((t) => !t.passed).map((t) => t.name);
  const solved =
    check.compilePassed &&
    (check.testsTotal > 0
      ? check.testsPassed === check.testsTotal
      : !evalCase.testCode?.trim() && hallucinations.length === 0);
  return {
    solved,
    compilePassed: check.compilePassed,
    testsPassed: check.testsPassed,
    testsTotal: check.testsTotal,
    testsFailedNames: failedNames,
    hallucinations,
    failureReason: !check.compilePassed
      ? 'The code does not compile.'
      : check.testRunnerError
        ? check.testRunnerError.slice(0, 500)
        : check.testsTotal > 0
          ? `${check.testsTotal - check.testsPassed} of ${check.testsTotal} tests failed.`
          : 'The code does not meet the task.',
  };
}

export async function scoreAttempt(
  setting: EvalSetting,
  evalCase: EvalCase,
  result: EvalRunnerResultInput,
): Promise<EvalScore> {
  const problem = notComparable(setting, result);
  if (problem) return { ...NOT_SCORED, status: 'error', ...problem };

  const needsFiles = evalCase.hiddenTests.length === 0 && Boolean(evalCase.testCode?.trim());
  if (
    needsFiles &&
    result.files.length === 0 &&
    /changed files could not be stored/i.test(result.errorDetail ?? '')
  ) {
    return {
      ...NOT_SCORED,
      status: 'error',
      errorCode: 'files_missing',
      failureReason: 'The changed files were too large to check.',
      wasDowngraded: false,
    };
  }

  // Without a test result nobody knows whether the task was solved.
  if (evalCase.hiddenTests.length > 0 && result.outcome === 'finished' && !result.tests) {
    return {
      ...NOT_SCORED,
      status: 'error',
      errorCode: 'tests_not_run',
      failureReason: 'The hidden tests did not run.',
      wasDowngraded: false,
    };
  }

  const isAnswer = evalCase.executionMode === 'single_shot' && evalCase.hiddenTests.length === 0;
  const { solved, failureReason, ...score } = isAnswer
    ? await scoreAnswer(evalCase, result)
    : await scoreProject(evalCase, result);

  if (result.outcome === 'timeout' || result.outcome === 'spend_limit') {
    return {
      ...score,
      status: 'failed',
      errorCode: result.outcome,
      failureReason:
        result.outcome === 'timeout'
          ? 'Stopped at the time limit.'
          : 'Stopped at the spend limit for one attempt.',
      wasDowngraded: false,
    };
  }
  const suspect = solved && evalCase.hiddenTests.length > 0 ? filesTouchingTestTools(result.files) : [];
  return {
    ...score,
    status: solved ? 'passed' : 'failed',
    errorCode: null,
    failureReason: !solved
      ? failureReason
      : suspect.length > 0
        ? `Check this pass by hand. ${suspect.slice(0, 3).join(', ')} uses the test tools outside a test.`
        : null,
    wasDowngraded: false,
  };
}
