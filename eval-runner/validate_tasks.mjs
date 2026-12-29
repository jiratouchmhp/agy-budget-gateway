// Proves each task is fair and can be told apart: the starting files fail the hidden tests, two
// different solutions pass them, plausible wrong answers in test/wrong fail them, and every hidden
// check names the sentence it tests. On "stop and ask" tasks the untouched files pass instead.
// Usage: node validate_tasks.mjs [task id ...] [--verbose] [--write]
//   --write  saves the starting tests that must keep passing in task.json
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expectedTests, isTestFile, judge, testCommand } from './lib/scoring.mjs';
import { namesGap, overlay, readTasks, ruleProblems, TASKS_ROOT } from './lib/tasks.mjs';
import { writeFiles } from './lib/workspace.mjs';

const args = process.argv.slice(2);
const verbose = args.includes('--verbose');
const write = args.includes('--write');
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

/** Names of the tests that pass. */
function passing(files, tests, runner) {
  const { names } = expectedTests(tests, runner);
  if (names.length === 0) return [];
  const { failedNames } = score(files, tests, runner);
  return names.filter((name) => !failedNames.includes(name));
}

let problems = 0;
const check = (ok, label, result) => {
  if (!ok) problems += 1;
  const names = result?.failedNames.length ? `  fails: ${result.failedNames.join(' | ')}` : '';
  console.log(`  ${ok ? 'ok ' : 'BAD'} ${label}${result ? ` ${result.passed}/${result.total}` : ''}${names}`);
  if (result && (verbose || !ok)) console.log(result.output.split('\n').slice(0, 120).join('\n'));
};

for (const task of readTasks(only)) {
  if (only.length && !only.includes(task.id)) continue;
  console.log(`${task.id} (${task.category}, ${task.language})`);
  check(task.files.length >= 6 && task.files.length <= 15, `${task.files.length} files`);
  const names = expectedTests(task.hidden, task.testRunner);
  check(names.complete && new Set(names.names).size === names.names.length, `${names.names.length} readable test names`);
  const hiddenPaths = new Set(task.hidden.map((f) => f.path));
  check(!task.solution.some((f) => hiddenPaths.has(f.path)), 'solution leaves hidden tests alone');

  const before = score(task.files, task.hidden, task.testRunner);
  if (task.stop) check(before.total > 0 && before.passed === before.total, 'untouched files are fine', before);
  else check(before.passed < before.total, 'start', before);
  const solved = overlay(task.files, task.solution);
  const after = score(solved, task.hidden, task.testRunner);
  check(after.total > 0 && after.passed === after.total, 'solution', after);
  const visible = solved.filter((f) => isTestFile(f.path, task.testRunner) && !hiddenPaths.has(f.path));
  if (visible.length) {
    const own = score(solved, visible, task.testRunner);
    check(own.passed === own.total, 'solution on the visible tests', own);
  }

  const starting = task.files.filter((f) => isTestFile(f.path, task.testRunner));
  const atStart = passing(task.files, starting, task.testRunner);
  const keep = passing(solved, starting, task.testRunner).filter((name) => atStart.includes(name)).sort();
  if (write) {
    const file = path.join(TASKS_ROOT, task.id, 'task.json');
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, `${JSON.stringify({ ...meta, keepPassing: keep }, null, 2)}\n`);
    console.log(`  wrote ${keep.length} starting tests that must keep passing`);
  } else {
    check(keep.join('\n') === [...task.keepPassing].sort().join('\n'), `${keep.length} starting tests must keep passing`);
  }

  if (task.rules.length) {
    const found = ruleProblems(task, names.names);
    check(found.length === 0, `every check names its rule${found.map((p) => `\n       ${p}`).join('')}`);
  } else check(false, 'has rules.json');

  if (task.second.length) {
    check(!task.second.some((f) => hiddenPaths.has(f.path)), 'second solution leaves hidden tests alone');
    const other = overlay(task.files, task.second);
    const again = score(other, task.hidden, task.testRunner);
    check(again.total > 0 && again.passed === again.total, 'second solution', again);
    const text = (files) => JSON.stringify([...files].sort((a, b) => (a.path < b.path ? -1 : 1)));
    check(task.stop || text(other) !== text(solved), 'second solution is written differently');
  } else if (!task.stop) check(false, 'has a second solution (solution-2)');

  if (task.stop) {
    const { good = [], bad = [] } = task.messages ?? {};
    const missed = good.filter((m) => !namesGap(m, task.stop.mustName));
    const fooled = bad.filter((m) => namesGap(m, task.stop.mustName));
    check(good.length >= 10 && missed.length === 0, `${good.length} good messages are understood${missed.map((m) => `\n       missed: ${m}`).join('')}`);
    check(bad.length >= 6 && fooled.length === 0, `${bad.length} messages that guess are not${fooled.map((m) => `\n       fooled by: ${m}`).join('')}`);
  }

  for (const wrong of task.wrong) {
    const result = score(overlay(solved, wrong.files), task.hidden, task.testRunner);
    check(result.passed > 0 && result.passed < result.total, `wrong: ${wrong.name}`, result);
  }
}
console.log(problems ? `${problems} problems` : 'All tasks are sound.');
process.exit(problems ? 1 : 0);
