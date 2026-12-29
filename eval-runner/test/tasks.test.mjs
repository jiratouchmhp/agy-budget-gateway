import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readTasks, TASKS_ROOT, toIndex } from '../lib/tasks.mjs';

const tasks = readTasks();

test('full and quick task sets cover every job type in both languages', () => {
  const count = (list, key) =>
    Object.fromEntries(Object.entries(Object.groupBy(list, (t) => t[key])).map(([k, v]) => [k, v.length]));
  assert.deepEqual(count(tasks, 'set'), { full: 28, quick: 8 });
  assert.deepEqual(
    count(
      tasks.filter((t) => t.set === 'full'),
      'category',
    ),
    { bug_fix: 4, feature: 5, refactor: 3, unit_testing: 3, config_build: 3, sql_schema: 2, grounded_sdk: 2, security: 2, stop_and_ask: 4 },
  );
  assert.deepEqual(count(tasks, 'language'), { typescript: 20, python: 16 });
  for (const t of tasks) assert.equal(t.testRunner, t.language === 'python' ? 'python' : 'node', t.id);
});

test('index.json is up to date and leaves solutions out', () => {
  const stored = JSON.parse(fs.readFileSync(path.join(TASKS_ROOT, 'index.json'), 'utf8'));
  assert.deepEqual(stored, toIndex(tasks), 'run node build_tasks.mjs');
  for (const entry of stored) assert.equal('solution' in entry, false);
});

test('the agent is never told about the hidden tests', () => {
  for (const t of tasks) {
    const given = new Set(t.files.map((f) => f.path));
    for (const file of t.hidden) assert.equal(given.has(file.path), false, `${t.id} ${file.path}`);
    const text = [t.prompt, ...t.files.map((f) => f.content)].join('\n').toLowerCase();
    assert.equal(text.includes('hidden test'), false, t.id);
  }
});

test('tasks fit the limits of the task store', () => {
  for (const t of tasks) {
    assert.ok(t.title.length <= 200 && t.prompt.length <= 100_000 && t.files.length <= 64 && t.hidden.length <= 64, t.id);
    assert.ok([...t.files, ...t.hidden].every((f) => f.path.length <= 256 && f.content.length <= 250_000), t.id);
  }
});
