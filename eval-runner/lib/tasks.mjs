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

const readJson = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null);

export function readTasks(only = []) {
  const filter = only.length ? new Set(only) : null;
  return fs
    .readdirSync(TASKS_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && (!filter || filter.has(entry.name)))
    .map((entry) => {
      const root = path.join(TASKS_ROOT, entry.name);
      const meta = JSON.parse(fs.readFileSync(path.join(root, 'task.json'), 'utf8'));
      const wrongRoot = path.join(WRONG_ROOT, entry.name);
      return {
        set: 'full',
        keepPassing: [],
        stop: null,
        ...meta,
        id: entry.name,
        rules: readJson(path.join(root, 'rules.json')) ?? [],
        messages: readJson(path.join(root, 'stop-messages.json')),
        second: readFolder(path.join(root, 'solution-2')),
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
    taskSet: task.set,
    title: task.title,
    jobType: task.category,
    language: task.language,
    testRunner: task.testRunner,
    prompt: task.prompt,
    files: task.files,
    hiddenTests: task.hidden,
    grading: { taskId: task.id, rules: task.rules, keepPassing: task.keepPassing, stop: task.stop },
  }));

/** Does a final message name what is missing? It needs one match from every group. */
export const namesGap = (message, mustName) =>
  mustName.every((group) => group.some((pattern) => new RegExp(pattern, 'iu').test(message)));

const tidy = (text) => text.replace(/\s+/g, ' ').trim();

/** Problems with the notes that say which rule each hidden check tests. Empty when all is well. */
export function ruleProblems(task, checkNames) {
  const problems = [];
  const labels = new Set();
  for (const { check, file, rule, missed } of task.rules) {
    if (!checkNames.includes(check)) problems.push(`"${check}" is not a hidden check`);
    const source = file === 'prompt' ? task.prompt : task.files.find((f) => f.path === file)?.content;
    if (source === undefined) problems.push(`${check}: there is no file ${file}`);
    else if (!tidy(source).includes(tidy(rule))) problems.push(`${check}: "${rule.slice(0, 60)}" is not in ${file}`);
    if (!missed || missed.length > 45) problems.push(`${check}: "missed" needs 1 to 45 characters`);
    if (labels.has(missed)) problems.push(`${check}: "${missed}" is used twice`);
    labels.add(missed);
  }
  for (const name of checkNames) {
    const count = task.rules.filter((r) => r.check === name).length;
    if (count !== 1) problems.push(`"${name}" has ${count} rules, it needs one`);
  }
  return problems;
}
