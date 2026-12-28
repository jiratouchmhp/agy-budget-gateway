// Reads the task folders. Used by the build and validation scripts, not by the container.
import fs from 'node:fs';
import path from 'node:path';

export const TASKS_ROOT = path.resolve(import.meta.dirname, '..', 'tasks');
export const WRONG_ROOT = path.resolve(import.meta.dirname, '..', 'test', 'wrong');

export function readFolder(root) {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.parentPath.includes('__pycache__'))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .map((file) => ({
      path: path.relative(root, file).split(path.sep).join('/'),
      content: fs.readFileSync(file, 'utf8'),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

export function readTasks() {
  return fs
    .readdirSync(TASKS_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const root = path.join(TASKS_ROOT, entry.name);
      const meta = JSON.parse(fs.readFileSync(path.join(root, 'task.json'), 'utf8'));
      const wrongRoot = path.join(WRONG_ROOT, entry.name);
      return {
        ...meta,
        id: entry.name,
        files: readFolder(path.join(root, 'files')),
        hidden: readFolder(path.join(root, 'hidden')),
        solution: readFolder(path.join(root, 'solution')),
        wrong: fs.existsSync(wrongRoot)
          ? fs.readdirSync(wrongRoot).sort().map((name) => ({ name, files: readFolder(path.join(wrongRoot, name)) }))
          : [],
      };
    })
    .sort((a, b) => a.order - b.order);
}

export const overlay = (...layers) => {
  const merged = new Map();
  for (const file of layers.flat()) merged.set(file.path, file.content);
  return [...merged].map(([file, content]) => ({ path: file, content }));
};

/** What `scripts/build-eval-tasks.mjs` copies into the Control Plane, in display order. No solutions. */
export const toIndex = (tasks) =>
  tasks.map((task) => ({
    taskId: task.id,
    title: task.title,
    jobType: task.category,
    language: task.language,
    testRunner: task.testRunner,
    prompt: task.prompt,
    files: task.files,
    hiddenTests: task.hidden,
  }));
