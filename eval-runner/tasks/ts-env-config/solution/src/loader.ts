import fs from 'node:fs';
import path from 'node:path';
import { addFile, addVariables, type Drafts, loadFileChain, type Schema } from './layers.ts';
import { resolve } from './resolve.ts';
import { type Problem, Settings, SettingsError } from './settings.ts';

export interface LoadOptions {
  /** Folder with schema.json, default.json and files for single environments. */
  dir: string;
  /** Environment variables. */
  env: Record<string, string | undefined>;
}

/** Loads the settings as docs/settings.md describes. */
export function loadSettings({ dir, env }: LoadOptions): Settings {
  const schema: Schema = JSON.parse(fs.readFileSync(path.join(dir, 'schema.json'), 'utf8'));
  const rawEnv = Object.hasOwn(env, 'APP_ENV') ? env.APP_ENV : undefined;
  const environment = rawEnv || 'development';
  if (!schema.environments.includes(environment)) {
    throw new SettingsError([{ setting: 'APP_ENV', problem: 'unknown' }]);
  }

  const drafts: Drafts = new Map();
  const unknown = new Set<string>();
  for (const data of loadFileChain(dir, environment)) {
    for (const key of addFile(drafts, schema, data)) unknown.add(key);
  }
  addVariables(drafts, schema, env);

  const { entries, problems } = resolve(schema, environment, drafts);
  const all = problems.filter((problem) => !unknown.has(problem.setting));
  for (const setting of unknown) all.push({ setting, problem: 'unknown' });
  if (all.length > 0) throw new SettingsError(all.sort(bySetting));
  return new Settings(environment, entries);
}

const bySetting = (a: Problem, b: Problem) => (a.setting < b.setting ? -1 : a.setting > b.setting ? 1 : 0);
