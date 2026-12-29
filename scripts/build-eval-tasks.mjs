#!/usr/bin/env node
/**
 * Copies the ready-made coding tasks into the Control Plane, without their solutions.
 *
 *   node scripts/build-eval-tasks.mjs          write apps/api/src/services/evalTasks.json
 *   node scripts/build-eval-tasks.mjs --check  fail when that file is out of date
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SOURCE = path.join(root, 'eval-runner/tasks/index.json');
export const OUTPUT = path.join(root, 'apps/api/src/services/evalTasks.json');

const TEXT_FIELDS = ['taskId', 'title', 'jobType', 'language', 'testRunner', 'prompt'];

function cleanFiles(taskId, field, files) {
  if (!Array.isArray(files)) throw new Error(`${taskId}: ${field} must be a list`);
  return files.map(({ path: file, content }) => {
    const unsafe =
      typeof file !== 'string' || !file || /^([/\\]|[A-Za-z]:)/.test(file) || file.split(/[/\\]/).includes('..');
    if (unsafe) throw new Error(`${taskId}: ${field} has a bad path`);
    if (typeof content !== 'string') throw new Error(`${taskId}: ${file} has no content`);
    return { path: file, content };
  });
}

/**
 * Keeps only the fields the Control Plane needs, so `solution` can't slip through. The Control
 * Plane never sends `hiddenTests` or `grading` to a browser or a model.
 */
export function buildEvalTasks(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) throw new Error('No tasks found');
  const ids = new Set();
  return tasks.map((task) => {
    for (const field of TEXT_FIELDS) {
      if (typeof task[field] !== 'string' || !task[field].trim()) {
        throw new Error(`${task.taskId ?? 'task'}: ${field} is missing`);
      }
    }
    if (ids.has(task.taskId)) throw new Error(`${task.taskId}: used twice`);
    ids.add(task.taskId);
    const hiddenTests = cleanFiles(task.taskId, 'hiddenTests', task.hiddenTests);
    if (hiddenTests.length === 0) throw new Error(`${task.taskId}: has no hidden tests`);
    return {
      ...Object.fromEntries(TEXT_FIELDS.map((field) => [field, task[field]])),
      taskSet: task.taskSet ?? 'full',
      files: cleanFiles(task.taskId, 'files', task.files),
      hiddenTests,
      grading: task.grading,
    };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const tasks = buildEvalTasks(JSON.parse(fs.readFileSync(SOURCE, 'utf8')));
    const next = `${JSON.stringify(tasks, null, 2)}\n`;
    if (!process.argv.includes('--check')) {
      fs.writeFileSync(OUTPUT, next);
      console.log(`Wrote ${tasks.length} tasks to ${path.relative(root, OUTPUT)}`);
    } else if (fs.readFileSync(OUTPUT, 'utf8') !== next) {
      throw new Error('evalTasks.json is out of date. Run: node scripts/build-eval-tasks.mjs');
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
