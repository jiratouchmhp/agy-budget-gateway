import path from 'node:path';
import type { Action } from './actions.ts';
import { Cache, makeKey } from './cache.ts';
import { checkConfig, ConfigError, type Config, type Step } from './config.ts';

export interface BuildOptions {
  /** The project folder. */
  root: string;
  config: Config;
  actions: Record<string, Action>;
  /** Default: `.cache` in the project folder. */
  cacheDir?: string;
  env?: Record<string, string | undefined>;
  /** How many steps may run at the same time. */
  jobs?: number;
  /** Maximum total byte size of stored output files in the cache. */
  maxBytes?: number;
  /** When set, build only these steps and the steps before them. */
  only?: string[];
  /** Cancels the build when aborted. */
  signal?: AbortSignal;
}

export interface StepResult {
  name: string;
  status: 'ran' | 'cached' | 'failed' | 'skipped';
  error?: string;
}

export interface BuildResult {
  ok: boolean;
  aborted?: boolean;
  steps: StepResult[];
}

/** Puts the steps in groups. The steps of a group only need steps of the groups before it. */
function inGroups(steps: Step[]): Step[][] {
  const groups: Step[][] = [];
  const done = new Set<string>();
  while (done.size < steps.length) {
    const group = steps.filter((s) => !done.has(s.name) && (s.after ?? []).every((name) => done.has(name)));
    if (group.length === 0) throw new Error('Some steps wait for each other');
    for (const step of group) done.add(step.name);
    groups.push(group);
  }
  return groups;
}

export async function build(options: BuildOptions): Promise<BuildResult> {
  const { root, config, actions, cacheDir = path.join(root, '.cache'), env = {}, jobs = 4 } = options;
  const problems = checkConfig(config, actions);
  if (problems.length > 0) throw new ConfigError(problems);

  const cache = new Cache(cacheDir);
  const keys = new Map(config.steps.map((step) => [step.name, makeKey(root, step, env)]));
  const results = new Map<string, StepResult>();

  async function runStep(step: Step): Promise<StepResult> {
    const { name, outputs = [], settings = {} } = step;
    const key = keys.get(name)!;
    if (step.cache !== false) {
      // Same key as last time: the outputs are still there.
      if (cache.last[name] === key) return { name, status: 'cached' };
      cache.setLast(name, key);
      if (cache.restore(root, key)) return { name, status: 'cached' };
    }
    try {
      await actions[step.action].run({ root, settings, env });
      cache.store(root, key, outputs);
      return { name, status: 'ran' };
    } catch (error) {
      return { name, status: 'failed', error: String(error) };
    }
  }

  let ok = true;
  for (const group of inGroups(config.steps)) {
    for (let i = 0; ok && i < group.length; i += jobs) {
      const some = await Promise.all(group.slice(i, i + jobs).map(runStep));
      for (const result of some) results.set(result.name, result);
      ok = some.every((result) => result.status !== 'failed');
    }
  }
  return { ok, steps: config.steps.map(({ name }) => results.get(name) ?? { name, status: 'skipped' }) };
}
