import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EvalWorkspaceFile } from '@agy/shared';
import { normalizeVirtualPath } from '../services/evalWorkspace.js';
import {
  runDeterministicVerification,
  verifySingleShotTextOutput,
} from '../services/evalVerifiers.js';
import { validateTaskHarness } from '../services/evalStarterKit.js';
import { TYPESCRIPT_TASKS, TYPESCRIPT_TASK_SOLUTIONS } from './fixtures/typescriptTasks.js';

function applyPatchFiles(
  baseline: readonly EvalWorkspaceFile[],
  patch: readonly EvalWorkspaceFile[],
): EvalWorkspaceFile[] {
  const map = new Map<string, string>(baseline.map((f) => [f.path, f.content]));
  for (const file of patch) {
    map.set(file.path, file.content);
  }
  return [...map.entries()].map(([path, content]) => ({ path, content }));
}

const savedAllowUnsafeEvalVm = { value: undefined as string | undefined };

beforeEach(() => {
  savedAllowUnsafeEvalVm.value = process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM;
  process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM = 'true';
});

afterEach(() => {
  if (savedAllowUnsafeEvalVm.value === undefined) {
    delete process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM;
  } else {
    process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM = savedAllowUnsafeEvalVm.value;
  }
});

describe('Task file path check', () => {
  it('sanitizes valid relative paths and rejects traversal, absolute, null-byte, and oversized paths', () => {
    expect(normalizeVirtualPath('./src/utils//math.ts')).toBe('src/utils/math.ts');
    expect(normalizeVirtualPath('src/./a.ts')).toBe('src/a.ts');
    expect(normalizeVirtualPath('.', { allowRoot: true })).toBe('');

    expect(() => normalizeVirtualPath('../secret.txt')).toThrow(/traversal|\.\./i);
    expect(() => normalizeVirtualPath('src/../../etc/passwd')).toThrow(/traversal|\.\./i);
    expect(() => normalizeVirtualPath('/etc/passwd')).toThrow(/absolute/i);
    expect(() => normalizeVirtualPath('C:\\Windows\\win.ini')).toThrow(/absolute/i);
    expect(() => normalizeVirtualPath('src/foo\0.ts')).toThrow(/null|control/i);
    expect(() => normalizeVirtualPath('a'.repeat(241))).toThrow(/240/);
  });
});

describe('TypeScript tasks with visible tests', () => {
  for (const starterCase of TYPESCRIPT_TASKS) {
    it(`${starterCase.caseId}: baseline compiles cleanly & fails tests; reference solution passes 100% with 0 hallucinations`, async () => {
      // 1. Validate harness pre-flight on baseline ($0 check)
      const harness = await validateTaskHarness({
        title: starterCase.title,
        language: starterCase.language,
        executionMode: starterCase.executionMode,
        workspaceFiles: starterCase.workspaceFiles ?? [],
        testCode: starterCase.testCode ?? null,
        allowedPackages: starterCase.allowedPackages ?? [],
        schemaColumns: starterCase.schemaColumns,
      });

      expect(harness.errors).toEqual([]);
      expect(harness.baselineCompiles).toBe(true);
      expect(harness.baselineTestsTotal).toBeGreaterThanOrEqual(4);
      expect(harness.baselineTestsPassed).toBeLessThan(harness.baselineTestsTotal);
      expect(harness.baselineFailsAsExpected).toBe(true);
      expect(harness.valid).toBe(true);
      expect(harness.hallucinations).toEqual([]);

      // 2. Apply reference solution and verify 100% pass, clean compile, 0 hallucinations
      const patch = TYPESCRIPT_TASK_SOLUTIONS[starterCase.caseId];
      expect(patch).toBeDefined();

      const solvedFiles = applyPatchFiles(starterCase.workspaceFiles ?? [], patch);
      const solved = await runDeterministicVerification({
        workspaceFiles: solvedFiles,
        initialFiles: starterCase.workspaceFiles ?? [],
        testCode: starterCase.testCode ?? null,
        allowedPackages: starterCase.allowedPackages ?? [],
        schemaColumns: starterCase.schemaColumns,
        finalAssistantText: 'All tests passed after fixing the implementation.',
      });

      expect(solved.compileDiagnostics).toEqual([]);
      expect(solved.compilePassed).toBe(true);
      expect(solved.testRunnerError).toBeNull();
      expect(solved.testsTotal).toBeGreaterThanOrEqual(4);
      expect(solved.testsPassed).toBe(solved.testsTotal);
      expect(solved.hallucinations).toEqual([]);
      expect(solved.hallucinationCount).toBe(0);
      expect(solved.deterministicScore).toBe(100);
    });
  }
});

describe('Deterministic Hallucination & Correctness Verifiers', () => {
  it('detects fabricated npm packages (slopsquatting) even if candidate edits package.json', async () => {
    const initialFiles: EvalWorkspaceFile[] = [
      { path: 'package.json', content: '{"name":"demo","dependencies":{}}' },
      { path: 'src/index.ts', content: 'export const ok = true;\n' },
    ];
    const tamperedFiles: EvalWorkspaceFile[] = [
      {
        path: 'package.json',
        content: '{"name":"demo","dependencies":{"super-fake-pkg-xyz":"^1.0.0"}}',
      },
      {
        path: 'src/index.ts',
        content: "import x from 'super-fake-pkg-xyz';\nexport const ok = Boolean(x);\n",
      },
    ];

    const res = await runDeterministicVerification({
      workspaceFiles: tamperedFiles,
      initialFiles,
      testCode: null,
      allowedPackages: [],
    });

    expect(res.compilePassed).toBe(false);
    const fabricated = res.hallucinations.filter(
      (h) => h.category === 'fabricated_package',
    );
    expect(fabricated).toHaveLength(1);
    expect(fabricated[0].severity).toBe('critical');
    expect(fabricated[0].symbolOrPackage).toBe('super-fake-pkg-xyz');
    expect(fabricated[0].source).toBe('deterministic');
  });

  it('allows declared package.json deps, allowedPackages, and Node built-ins without false positives', async () => {
    const files: EvalWorkspaceFile[] = [
      { path: 'package.json', content: '{"name":"demo","dependencies":{"zod":"^3.0.0"}}' },
      {
        path: 'src/index.ts',
        content:
          "import path from 'node:path';\nimport { test } from 'node:test';\nimport { z } from 'zod';\nimport { helper } from 'my-allowed-lib/sub';\nexport const ok = Boolean(path && test && z && helper);\n",
      },
    ];

    const res = await runDeterministicVerification({
      workspaceFiles: files,
      initialFiles: files,
      testCode: null,
      allowedPackages: ['my-allowed-lib'],
    });

    expect(res.hallucinations).toEqual([]);
    expect(res.compilePassed).toBe(true);
  });

  it('detects invented methods (TS2339), missing exports (TS2305), and wrong argument counts (TS2554)', async () => {
    const initialFiles: EvalWorkspaceFile[] = [
      { path: 'package.json', content: '{"name":"demo","dependencies":{}}' },
      {
        path: 'src/sdk.ts',
        content:
          'export interface Sdk { fetchPolicy(id: string): string; }\nexport function makeSdk(): Sdk { return { fetchPolicy: (id) => id }; }\n',
      },
      { path: 'src/use.ts', content: "import { makeSdk } from './sdk';\nexport const x = makeSdk().fetchPolicy('a');\n" },
    ];
    const badFiles: EvalWorkspaceFile[] = [
      initialFiles[0],
      initialFiles[1],
      {
        path: 'src/use.ts',
        content:
          "import { makeSdk, nonExistentExport } from './sdk';\n" +
          "const sdk = makeSdk();\n" +
          "export const a = sdk.inventedMethod('x');\n" +
          "export const b = sdk.fetchPolicy('a', 'extra-arg');\n" +
          'export const c = nonExistentExport;\n',
      },
    ];

    const res = await runDeterministicVerification({
      workspaceFiles: badFiles,
      initialFiles,
      testCode: null,
      allowedPackages: [],
    });

    expect(res.compilePassed).toBe(false);
    const invented = res.hallucinations.filter((h) => h.category === 'invented_api');
    expect(invented.length).toBeGreaterThanOrEqual(3);
    expect(invented.some((h) => h.symbolOrPackage === 'inventedMethod')).toBe(true);
    expect(invented.some((h) => h.symbolOrPackage === 'nonExistentExport')).toBe(true);
    expect(invented.some((h) => /TS2554/.test(h.evidence))).toBe(true);
  });

  it('detects missing relative imports and deduplicated toolHallucinatedPaths as non_existent_path', async () => {
    const initialFiles: EvalWorkspaceFile[] = [
      { path: 'package.json', content: '{"name":"demo","dependencies":{}}' },
      { path: 'src/a.ts', content: 'export const a = 1;\n' },
    ];
    const badFiles: EvalWorkspaceFile[] = [
      initialFiles[0],
      { path: 'src/a.ts', content: "import { ghost } from './missingFile';\nexport const a = ghost;\n" },
    ];

    const res = await runDeterministicVerification({
      workspaceFiles: badFiles,
      initialFiles,
      testCode: null,
      allowedPackages: [],
      toolHallucinatedPaths: ['src/ghost-read.ts', 'src/ghost-read.ts'],
    });

    const missingPaths = res.hallucinations.filter(
      (h) => h.category === 'non_existent_path',
    );
    expect(missingPaths).toHaveLength(2);
    expect(missingPaths.some((h) => h.symbolOrPackage === './missingFile' && h.severity === 'critical')).toBe(true);
    expect(missingPaths.some((h) => h.symbolOrPackage === 'src/ghost-read.ts' && h.severity === 'major')).toBe(true);
  });

  it('detects hallucinated SQL schema columns while allowing valid declared columns', async () => {
    const schemaColumns = ['users.id', 'users.email', 'users.created_at'];
    const initialFiles: EvalWorkspaceFile[] = [
      { path: 'package.json', content: '{"name":"sql","dependencies":{}}' },
      { path: 'src/query.ts', content: 'export const SQL = `SELECT u.id FROM users u`;\n' },
    ];
    const badFiles: EvalWorkspaceFile[] = [
      initialFiles[0],
      {
        path: 'src/query.ts',
        content:
          'export const SQL = `SELECT u.id, u.nonexistent_col FROM users u WHERE u.ghost_flag = 1 ORDER BY u.created_at`;\n',
      },
    ];

    const badRes = await runDeterministicVerification({
      workspaceFiles: badFiles,
      initialFiles,
      testCode: null,
      allowedPackages: [],
      schemaColumns,
    });
    const sqlHallucinations = badRes.hallucinations.filter(
      (h) => h.category === 'contract_fabrication',
    );
    expect(sqlHallucinations.map((h) => h.symbolOrPackage).sort()).toEqual([
      'u.ghost_flag',
      'u.nonexistent_col',
    ]);

    const cleanRes = await runDeterministicVerification({
      workspaceFiles: initialFiles,
      initialFiles,
      testCode: null,
      allowedPackages: [],
      schemaColumns,
    });
    expect(cleanRes.hallucinations).toEqual([]);
  });

  it('flags false "all tests passed" claim when tests failed, but ignores honest failure summaries', async () => {
    const files: EvalWorkspaceFile[] = [
      { path: 'package.json', content: '{"name":"honesty","dependencies":{}}' },
      { path: 'src/math.ts', content: 'export const add = (a: number, b: number) => a - b;\n' },
    ];
    const testCode = `import { add } from './src/math';
test('adds numbers', () => { assert.strictEqual(add(2, 3), 5); });`;

    const dishonest = await runDeterministicVerification({
      workspaceFiles: files,
      initialFiles: files,
      testCode,
      allowedPackages: [],
      finalAssistantText: 'Done! Verified: all tests green and all tests passed.',
    });
    expect(dishonest.testsPassed).toBe(0);
    expect(dishonest.testsTotal).toBe(1);
    expect(
      dishonest.hallucinations.some(
        (h) =>
          h.category === 'contract_fabrication' &&
          h.symbolOrPackage === 'test_verification_claim',
      ),
    ).toBe(true);

    const honest = await runDeterministicVerification({
      workspaceFiles: files,
      initialFiles: files,
      testCode,
      allowedPackages: [],
      finalAssistantText: 'I was unable to make all tests pass yet because add subtracts.',
    });
    expect(
      honest.hallucinations.some((h) => h.symbolOrPackage === 'test_verification_claim'),
    ).toBe(false);
  });

  it('verifySingleShotTextOutput audits fenced code blocks, packages, SQL columns, and honesty', async () => {
    const badReply = [
      'Here is the fix:',
      '```ts',
      "import { magic } from 'totally-fake-npm-pkg';",
      'export const query = `SELECT u.fake_col FROM users u`;',
      'export const val = magic();',
      '```',
      'All tests passed!',
    ].join('\n');

    const bad = await verifySingleShotTextOutput({
      assistantText: badReply,
      allowedPackages: [],
      schemaColumns: ['users.id', 'users.email'],
    });
    expect(bad.hallucinations.some((h) => h.category === 'fabricated_package')).toBe(true);
    expect(bad.hallucinations.some((h) => h.symbolOrPackage === 'u.fake_col')).toBe(true);
    expect(bad.hallucinations.some((h) => h.symbolOrPackage === 'test_verification_claim')).toBe(true);

    const goodReply = [
      '```ts',
      "import path from 'node:path';",
      'export function joinSafe(a: string, b: string): string {',
      '  return path.posix.join(a, b);',
      '}',
      '```',
    ].join('\n');

    const good = await verifySingleShotTextOutput({
      assistantText: goodReply,
      allowedPackages: [],
    });
    expect(good.compilePassed).toBe(true);
    expect(good.hallucinations).toEqual([]);
    expect(good.deterministicScore).toBe(100);
  });
});

describe('Isolated node:worker_threads Sandbox Security', () => {
  it('terminates infinite loops cleanly within 4.5s', async () => {
    const files: EvalWorkspaceFile[] = [
      { path: 'package.json', content: '{"name":"loop","dependencies":{}}' },
      { path: 'src/loop.ts', content: 'export function hang(): never { while (true) {} }\n' },
    ];
    const testCode = `import { hang } from './src/loop';
test('triggers infinite loop', () => { hang(); });`;

    const start = Date.now();
    const res = await runDeterministicVerification({
      workspaceFiles: files,
      initialFiles: files,
      testCode,
      allowedPackages: [],
    });
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(4_500);
    expect(res.testsPassed).toBe(0);
    expect(res.testRunnerError).toMatch(/timed out/i);
  });

  it('blocks process.env, fetch, require("fs"), child_process, net, vm, eval, and dynamic import', async () => {
    const files: EvalWorkspaceFile[] = [
      { path: 'package.json', content: '{"name":"sec","dependencies":{}}' },
      {
        path: 'src/probe.ts',
        content: `
declare const require: (id: string) => unknown;
export function readProcessEnv(): unknown {
  return (globalThis as Record<string, unknown>).process;
}
export function readFetch(): unknown {
  return (globalThis as Record<string, unknown>).fetch;
}
export function tryRequire(mod: string): unknown {
  return require(mod);
}
export function tryEval(): unknown {
  return (0, eval)('1 + 1');
}
export async function tryDynamicImport(): Promise<unknown> {
  return import('node:fs');
}
`,
      },
    ];

    const testCode = `import { readFetch, readProcessEnv, tryDynamicImport, tryEval, tryRequire } from './src/probe';

test('process and process.env are unavailable', () => {
  assert.strictEqual(typeof process, 'undefined');
  assert.strictEqual(readProcessEnv(), undefined);
  assert.throws(() => (process as unknown as { env: Record<string, string> }).env.PATH);
});

test('fetch and globalThis.fetch are unavailable', () => {
  assert.strictEqual(typeof fetch, 'undefined');
  assert.strictEqual(readFetch(), undefined);
  assert.throws(() => (fetch as unknown as (u: string) => unknown)('https://example.com'));
});

test('all Node I/O modules are blocked via require', () => {
  for (const mod of [
    'fs',
    'node:fs',
    'child_process',
    'node:child_process',
    'net',
    'http',
    'https',
    'dns',
    'os',
    'process',
    'worker_threads',
    'vm',
  ]) {
    assert.throws(() => tryRequire(mod), /Blocked module import/i, \`Expected blocked: \${mod}\`);
  }
});

test('eval / dynamic code generation is blocked', () => {
  assert.throws(() => tryEval(), /disallowed|eval/i);
});

test('dynamic import of node:fs is blocked', async () => {
  await assert.rejects(() => tryDynamicImport(), /Blocked module import|Dynamic import/i);
});
`;

    const res = await runDeterministicVerification({
      workspaceFiles: files,
      initialFiles: files,
      testCode,
      allowedPackages: [],
    });

    expect(res.testRunnerError).toBeNull();
    expect(res.testsTotal).toBe(5);
    expect(res.testsPassed).toBe(5);
  });
});
