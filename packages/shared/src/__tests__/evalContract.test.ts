import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AuthPhaseSchema,
  CreateEvalRunInputSchema,
  EvalCaseSchema,
  EvalRunSchema,
  EvalRunnerClaimResponseSchema,
  EvalRunnerResultInputSchema,
  EvalTaskFileSchema,
  agyModelId,
  jobTypeFromCategory,
  pickMostUsedSetting,
  redactEvalCase,
} from '../index.js';

describe('evaluation contract', () => {
  it('builds agy model IDs', () => {
    assert.equal(agyModelId({ modelId: 'gemini-4-neon', effort: 'xhigh' }), 'gemini-4-neon-xhigh');
    assert.equal(agyModelId({ modelId: 'gemini-4-neon', effort: 'default' }), 'gemini-4-neon');
  });

  it('maps categories to job types', () => {
    assert.equal(jobTypeFromCategory('Bug_Fix'), 'bug_fix');
    assert.equal(jobTypeFromCategory('custom'), 'other');
    assert.equal(jobTypeFromCategory(null), 'other');
  });

  it('replaces hidden tests with a count', () => {
    const full = EvalCaseSchema.parse({
      caseId: 'c',
      suiteId: 's',
      title: 't',
      promptText: 'p',
      hiddenTests: [{ path: 'tests/a.test.js', content: 'secret' }],
      testRunner: 'node',
      grading: { taskId: 'sample', rules: [], keepPassing: [], stop: null },
    });
    const redacted = redactEvalCase(full);
    assert.equal(redacted.hiddenTestCount, 1);
    assert.equal('grading' in redacted, false);
    assert.equal(redacted.grading, undefined);
    assert.equal(JSON.stringify(redacted).includes('secret'), false);
    assert.equal(redactEvalCase(redacted).hiddenTestCount, 1);
  });

  it('keeps task files inside the task folder', () => {
    for (const path of ['../x', 'a/../../x', '/etc/passwd', '\\x', 'C:\\x', 'a\0b']) {
      assert.equal(EvalTaskFileSchema.safeParse({ path, content: '' }).success, false, path);
    }
    assert.ok(EvalTaskFileSchema.safeParse({ path: 'src/a..b/[id].ts', content: '' }).success);
  });

  it('limits a run to 20 different settings and 5 attempts', () => {
    const parse = (settings: unknown, attempts?: number) =>
      CreateEvalRunInputSchema.safeParse({ suiteId: 's', settings, attempts }).success;
    const setting = { modelId: 'm', effort: 'low' };
    assert.ok(parse([setting], 5));
    assert.equal(parse([setting], 6), false);
    assert.equal(parse([setting], 0), false);
    assert.equal(parse([]), false);
    assert.equal(parse([setting, setting]), false);
    assert.equal(parse([{ modelId: 'm', effort: 'huge' }]), false);
    assert.equal(parse(Array.from({ length: 21 }, (_, i) => ({ modelId: `m${i}`, effort: 'low' }))), false);
  });

  it('fills defaults for runs stored before settings existed', () => {
    const run = EvalRunSchema.parse({
      runId: 'r',
      suiteId: 's',
      status: 'completed',
      targetModels: ['m'],
      maxBudgetUsd: 2,
      totalTrials: 1,
      completedTrials: 1,
      totalCostUsd: 0,
      createdBy: 'a',
      createdAt: '2026-12-01T00:00:00Z',
    });
    assert.equal(run.harness, 'builtin');
    assert.equal(run.attempts, 1);
    assert.equal(run.runnerState, null);
  });

  it('accepts a minimal runner result, clips long text and rejects bad counts', () => {
    const base = { runId: 'r', trialId: 't', workerId: 'w', outcome: 'infra_error' };
    const parsed = EvalRunnerResultInputSchema.parse({ ...base, finalText: 'x'.repeat(60_000) });
    assert.equal(parsed.finalText.length, 50_000);
    assert.equal(parsed.usage.inputTokens, 0);
    assert.equal(parsed.tests, null);
    const bad = { ...base, tests: { passed: 3, total: 2, failedNames: [] } };
    assert.equal(EvalRunnerResultInputSchema.safeParse(bad).success, false);
    assert.equal(
      EvalRunnerResultInputSchema.safeParse({ ...base, usage: { inputTokens: -1 } }).success,
      false,
    );
  });

  it('accepts the three claim replies', () => {
    assert.ok(EvalRunnerClaimResponseSchema.safeParse({ done: true }).success);
    assert.ok(EvalRunnerClaimResponseSchema.safeParse({ wait: true }).success);
    assert.equal(EvalRunnerClaimResponseSchema.safeParse({ trial: {} }).success, false);
  });

  it('knows the runner key type', () => {
    assert.equal(AuthPhaseSchema.parse('eval_runner'), 'eval_runner');
  });

  it('finds the most used setting among requests with a known effort', () => {
    const rows = [
      { modelId: 'gemini-4-neon', effort: 'medium', requests: 30 },
      { modelId: 'gemini-4-neon-medium', effort: 'MEDIUM', requests: 15 },
      { modelId: 'gemini-4-hydrogen', effort: 'low', requests: 15 },
      { modelId: 'gemini-4-hydrogen', effort: null, requests: 900 },
      { modelId: 'gemini-4-hydrogen', effort: 'minimal', requests: 900 },
    ];
    assert.deepEqual(pickMostUsedSetting(rows), {
      setting: { modelId: 'gemini-4-neon', effort: 'medium' },
      requests: 45,
      requestSharePct: 75,
    });
    assert.equal(pickMostUsedSetting(rows, 61), null);
    assert.equal(pickMostUsedSetting([], 0), null);
  });
});
