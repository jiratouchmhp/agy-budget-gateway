import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  STARTER_TASKS,
  parseStarterTasks,
  redactStarterTask,
  restoreStarterTests,
} from '../services/evalStarterKit.js';
import { runDeterministicVerification } from '../services/evalVerifiers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const index = path.join(root, 'eval-runner/tasks/index.json');
const script = path.join(root, 'scripts/build-eval-tasks.mjs');

const raw = {
  taskId: 'fix-add',
  title: 'Fix add',
  jobType: 'bug_fix',
  language: 'python',
  testRunner: 'python',
  taskSet: 'full',
  prompt: 'Fix it.',
  files: [{ path: 'add.py', content: 'x' }],
  hiddenTests: [{ path: 'test_add.py', content: 'hidden' }],
  grading: {
    taskId: 'fix-add',
    rules: [{ check: 'AddTests.test_sum', file: 'prompt', rule: 'Fix it.', missed: 'Wrong sum' }],
    keepPassing: [],
    stop: null,
  },
  solution: [{ path: 'add.py', content: 'the-answer' }],
};

describe('ready-made tasks', () => {
  it('are built without their solutions and with safe paths', async () => {
    const { buildEvalTasks } = (await import(pathToFileURL(script).href)) as {
      buildEvalTasks(tasks: unknown): unknown[];
    };
    const built = buildEvalTasks([raw]);
    expect(JSON.stringify(built)).not.toContain('the-answer');
    const { solution: _sol, ...expected } = raw;
    expect(built[0]).toEqual(expected);
    expect(() => buildEvalTasks([raw, raw])).toThrow('used twice');
    expect(() => buildEvalTasks([{ ...raw, hiddenTests: [] }])).toThrow('no hidden tests');
    expect(() =>
      buildEvalTasks([{ ...raw, files: [{ path: '../x', content: '' }] }]),
    ).toThrow('bad path');

    const [task] = parseStarterTasks(built);
    expect(task).toMatchObject({ caseId: 'fix-add', category: 'bug_fix', testRunner: 'python' });
    const redacted = redactStarterTask(task);
    expect(redacted).toMatchObject({ hiddenTestCount: 1 });
    expect(JSON.stringify(redacted)).not.toContain('"hidden"');
    expect(JSON.stringify(redacted)).not.toContain('Wrong sum');
    const [restored] = restoreStarterTests([{ ...redacted, title: 'Mine' }], [task]);
    expect(restored).toMatchObject({
      title: 'Mine',
      hiddenTests: raw.hiddenTests,
      testRunner: 'python',
      grading: raw.grading,
    });
    expect(restored.caseId).toBeUndefined();
  });

  it.runIf(fs.existsSync(index))(
    'match eval-runner/tasks',
    () => {
      execFileSync(process.execPath, [script, '--check'], { stdio: 'pipe' });
      expect(STARTER_TASKS.length).toBeGreaterThan(0);
    },
  );

  it.runIf(fs.existsSync(index))('have solutions that are not reported as invented code', async () => {
    const tasks = JSON.parse(fs.readFileSync(index, 'utf8')) as Array<typeof raw>;
    // Solutions are left out of index.json on purpose.
    const { readTasks } = (await import(
      pathToFileURL(path.join(root, 'eval-runner/lib/tasks.mjs')).href
    )) as { readTasks(): Array<{ id: string; solution: typeof raw.files }> };
    const solutions = new Map(readTasks().map((t) => [t.id, t.solution]));
    for (const task of tasks) {
      const solution = solutions.get(task.taskId) ?? [];
      if (task.jobType !== 'stop_and_ask') {
        expect(solution.length, task.taskId).toBeGreaterThan(0);
      }
      const files = new Map([...task.files, ...solution].map((f) => [f.path, f.content]));
      const { hallucinations } = await runDeterministicVerification({
        initialFiles: task.files,
        workspaceFiles: [...files].map(([path, content]) => ({ path, content })),
        testCode: null,
        allowedPackages: [],
      });
      expect(hallucinations, task.taskId).toEqual([]);
    }
  });
});
