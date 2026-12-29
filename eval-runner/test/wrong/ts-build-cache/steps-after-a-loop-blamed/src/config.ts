import path from 'node:path';
import type { Action } from './actions.ts';

export interface Step {
  name: string;
  action: string;
  inputs?: string[];
  outputs?: string[];
  after?: string[];
  env?: string[];
  settings?: Record<string, unknown>;
  cache?: boolean;
  deps?: string;
  pool?: string;
}

export interface Config {
  steps: Step[];
  pools?: Record<string, number>;
}

export interface Problem {
  step: string;
  code: string;
}

export class ConfigError extends Error {
  problems: Problem[];

  constructor(problems: Problem[]) {
    super(`build.json has mistakes: ${problems.map((p) => `${p.step} (${p.code})`).join(', ')}`);
    this.problems = problems;
  }
}

const FIELDS = new Set(['name', 'action', 'inputs', 'outputs', 'after', 'env', 'settings', 'cache', 'deps', 'pool']);

/** For every step the names of all steps before it, directly or through others. Copes with loops. */
export function stepsBefore(steps: Step[]): Map<string, Set<string>> {
  const after = new Map(steps.map((step) => [step.name, step.after ?? []]));
  const collect = (name: string) => {
    const found = new Set<string>();
    const open = [...after.get(name)!];
    for (let next = open.pop(); next !== undefined; next = open.pop()) {
      if (found.has(next) || !after.has(next)) continue;
      found.add(next);
      open.push(...after.get(next)!);
    }
    return found;
  };
  return new Map(steps.map(({ name }) => [name, collect(name)]));
}

/** The cleaned up path without a slash at the end, or null when it is not inside the project folder. */
export function cleanPath(file: string): string | null {
  if (typeof file !== 'string' || file === '' || path.posix.isAbsolute(file)) return null;
  const clean = path.posix.normalize(file).replace(/\/$/, '');
  return ['', '.', '..'].includes(clean) || clean.startsWith('../') ? null : clean;
}

/** The cleaned up path for a single file (never ending in `/`), or null when invalid. */
export function cleanFilePath(file: string): string | null {
  if (typeof file !== 'string' || file.endsWith('/')) return null;
  return cleanPath(file);
}

export function overlap(a: string, b: string): boolean {
  const [one, two] = [cleanPath(a), cleanPath(b)];
  if (one === null || two === null) return false;
  return one === two || one.startsWith(`${two}/`) || two.startsWith(`${one}/`);
}

function validPool(pools: Record<string, number> | undefined, name: string): boolean {
  if (!pools || !Object.hasOwn(pools, name)) return false;
  const limit = pools[name];
  return Number.isInteger(limit) && limit >= 1;
}

/** Mistakes in the config. Empty when all is well. */
export function checkConfig({ steps, pools }: Config, actions: Record<string, Action>): Problem[] {
  const names = new Set(steps.map((step) => step.name));
  const before = stepsBefore(steps);
  let stuck = steps;
  for (let last = -1; last !== stuck.length; ) {
    last = stuck.length;
    stuck = stuck.filter((step) => step.after?.some((other) => stuck.some((s) => s.name === other)));
  }
  const writtenOf = (step: Step) => [
    ...(step.outputs ?? []),
    ...(step.deps !== undefined && cleanFilePath(step.deps) !== null ? [step.deps] : []),
  ];

  return steps.flatMap((step, index) => {
    const { name, inputs = [], outputs = [], after = [], deps, pool } = step;
    const further = steps.slice(0, index);
    const usesOutputOf = (paths: string[], other: Step) =>
      paths.some((file) => (other.outputs ?? []).some((output) => overlap(file, output)));
    const validDeps = deps !== undefined && cleanFilePath(deps) !== null;

    const mistakes: Record<string, boolean> = {
      'unknown-field': Object.keys(step).some((field) => !FIELDS.has(field)),
      'unknown-action': !Object.hasOwn(actions, step.action),
      'unknown-step': after.some((other) => !names.has(other)),
      'unknown-pool': pool !== undefined && !validPool(pools, pool),
      'name-taken': further.some((other) => other.name === name),
      'bad-path': [...inputs, ...outputs].some((file) => cleanPath(file) === null) || (deps !== undefined && !validDeps),
      loop: stuck.includes(step),
      'output-taken': further.some((other) => writtenOf(step).some((a) => writtenOf(other).some((b) => overlap(a, b)))),
      'own-output': usesOutputOf(inputs, step) || (validDeps && [...inputs, ...outputs].some((file) => overlap(deps!, file))),
      'missing-after': steps.some((other) => other !== step && !before.get(name)!.has(other.name) && usesOutputOf(inputs, other)),
    };
    return Object.keys(mistakes)
      .filter((code) => mistakes[code])
      .map((code) => ({ step: name, code }));
  });
}
