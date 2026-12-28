// Writes tasks/index.json from the task folders. Run it after changing a task.
import fs from 'node:fs';
import path from 'node:path';
import { readTasks, TASKS_ROOT, toIndex } from './lib/tasks.mjs';

const tasks = toIndex(readTasks());
fs.writeFileSync(path.join(TASKS_ROOT, 'index.json'), `${JSON.stringify(tasks, null, 2)}\n`);
console.log(`Wrote ${tasks.length} tasks.`);
