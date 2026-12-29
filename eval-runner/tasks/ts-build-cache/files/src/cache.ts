import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Step } from './config.ts';

const known = new Map<string, string>();

/** Hash of one file. A file with the same size and time stamp is not read again. */
function hashFile(file: string): string {
  const { size, mtimeMs } = fs.statSync(file);
  const id = `${file} ${size} ${mtimeMs}`;
  const hash = known.get(id) ?? createHash('sha1').update(fs.readFileSync(file, 'utf8')).digest('hex');
  known.set(id, hash);
  return hash;
}

/** The file itself, or all files below a folder without those of editors, such as `.start.md.swp`. */
export function listFiles(root: string, file: string): string[] {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) return [];
  if (!file.endsWith('/')) return [file];
  return fs.readdirSync(full, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.')) return [];
    return listFiles(root, file + entry.name + (entry.isDirectory() ? '/' : ''));
  });
}

export function makeKey(root: string, step: Step, env: Record<string, string | undefined>): string {
  const hash = createHash('sha1').update(step.action).update(JSON.stringify(step.settings ?? {}));
  for (const name of step.env ?? []) hash.update(env[name] ?? '');
  for (const input of step.inputs ?? []) {
    for (const file of listFiles(root, input)) hash.update(hashFile(path.join(root, file)));
  }
  return hash.digest('hex');
}

/** One folder for each result. `last.json` holds the last key of every step. */
export class Cache {
  dir: string;
  last: Record<string, string> = {};

  constructor(dir: string) {
    this.dir = dir;
    const file = path.join(dir, 'last.json');
    if (fs.existsSync(file)) this.last = JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  setLast(step: string, key: string): void {
    this.last[step] = key;
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(path.join(this.dir, 'last.json'), JSON.stringify(this.last));
  }

  store(root: string, key: string, outputs: string[]): void {
    for (const file of outputs.flatMap((output) => listFiles(root, output))) {
      const target = path.join(this.dir, key, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      // A link takes no extra space on the disk.
      if (!fs.existsSync(target)) fs.linkSync(path.join(root, file), target);
    }
  }

  /** False when there is no result for this key. */
  restore(root: string, key: string): boolean {
    const folder = path.join(this.dir, key);
    if (!fs.existsSync(folder)) return false;
    for (const file of listFiles(folder, './')) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.rmSync(target, { force: true });
      fs.linkSync(path.join(folder, file), target);
    }
    return true;
  }
}
