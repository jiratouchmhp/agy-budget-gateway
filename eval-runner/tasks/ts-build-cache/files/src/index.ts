import fs from 'node:fs';
import { actions } from './actions.ts';
import { build } from './build.ts';

export { actions } from './actions.ts';
export type { Action, ActionContext } from './actions.ts';
export { build } from './build.ts';
export type { BuildOptions, BuildResult, StepResult } from './build.ts';
export { checkConfig, ConfigError } from './config.ts';
export type { Config, Problem, Step } from './config.ts';

// `npm run build`
if (process.argv[1] === import.meta.filename) {
  const { SHARED_CACHE: cacheDir } = process.env;
  const config = JSON.parse(fs.readFileSync('build.json', 'utf8'));
  const result = await build({ root: process.cwd(), config, actions, cacheDir, env: process.env });
  for (const { name, status, error = '' } of result.steps) console.log(status.padEnd(8), name, error);
  process.exitCode = result.ok ? 0 : 1;
}
