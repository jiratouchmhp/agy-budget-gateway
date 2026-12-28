// Proves each task can be told apart: the starting files fail the hidden tests, the solution
// passes them, and plausible wrong answers in test/wrong fail them.
// Usage: node validate_tasks.mjs [task id ...] [--verbose]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expectedTests, isTestFile, judge, testCommand } from './lib/scoring.mjs';
import { overlay, readTasks } from './lib/tasks.mjs';
import { writeFiles } from './lib/workspace.mjs';

const args = process.argv.slice(2);
const verbose = args.includes('--verbose');
const only = args.filter((a) => !a.startsWith('--'));
const driver = path.join(import.meta.dirname, 'python_tests.py');

if (!process.features.typescript) {
  console.error(`This node (${process.version}) cannot run TypeScript. Use an official Node 24 build.`);
  process.exit(2);
}

function score(files, tests, runner) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-'));
  try {
    writeFiles(dir, overlay(files, tests));
    const { command, args: commandArgs, parse } = testCommand(tests, runner, driver);
    const env = { PATH: process.env.PATH, HOME: dir, LANG: 'C.UTF-8' };
    const run = spawnSync(command, commandArgs, { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
    const result = judge(expectedTests(tests, runner), parse(run.stdout), run.status);
    return { ...result, output: run.stdout + run.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

let problems = 0;
const check = (ok, label, result) => {
  if (!ok) problems += 1;
  const names = result?.failedNames.length ? `  fails: ${result.failedNames.join(' | ')}` : '';
  console.log(`  ${ok ? 'ok ' : 'BAD'} ${label}${result ? ` ${result.passed}/${result.total}` : ''}${names}`);
  if (result && (verbose || !ok)) console.log(result.output.split('\n').slice(0, 120).join('\n'));
};

for (const task of readTasks()) {
  if (only.length && !only.includes(task.id)) continue;
  console.log(`${task.id} (${task.category}, ${task.language})`);
  check(task.files.length >= 6 && task.files.length <= 15, `${task.files.length} files`);
  const names = expectedTests(task.hidden, task.testRunner);
  check(names.complete && new Set(names.names).size === names.names.length, `${names.names.length} readable test names`);
  const hiddenPaths = new Set(task.hidden.map((f) => f.path));
  check(!task.solution.some((f) => hiddenPaths.has(f.path)), 'solution leaves hidden tests alone');

  const before = score(task.files, task.hidden, task.testRunner);
  check(before.passed < before.total, 'start', before);
  const solved = overlay(task.files, task.solution);
  const after = score(solved, task.hidden, task.testRunner);
  check(after.total > 0 && after.passed === after.total, 'solution', after);
  const visible = solved.filter((f) => isTestFile(f.path, task.testRunner) && !hiddenPaths.has(f.path));
  if (visible.length) {
    const own = score(solved, visible, task.testRunner);
    check(own.passed === own.total, 'solution on the visible tests', own);
  }
  for (const wrong of task.wrong) {
    const result = score(overlay(solved, wrong.files), task.hidden, task.testRunner);
    check(result.passed > 0 && result.passed < result.total, `wrong: ${wrong.name}`, result);
  }
}
console.log(problems ? `${problems} problems` : 'All tasks are sound.');
process.exit(problems ? 1 : 0);
