import type { Action } from './actions.ts';
import { normalizeRelPath, pathsOverlap, type NormalizedPath } from './paths.ts';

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

const ALLOWED_STEP_FIELDS = new Set([
  'name',
  'action',
  'inputs',
  'outputs',
  'after',
  'env',
  'settings',
  'cache',
  'deps',
  'pool',
]);

/** Returns, for each step index, the set of step indices reachable via one or more `after` links. */
export function computeAncestorIndices(steps: Step[]): Set<number>[] {
  const indicesByName = new Map<string, number[]>();
  for (let i = 0; i < steps.length; i++) {
    const list = indicesByName.get(steps[i].name);
    if (list) list.push(i);
    else indicesByName.set(steps[i].name, [i]);
  }

  return steps.map((step) => {
    const ancestors = new Set<number>();
    const stack: string[] = [...(step.after ?? [])];
    while (stack.length > 0) {
      const targetName = stack.pop()!;
      const matches = indicesByName.get(targetName);
      if (!matches) continue;
      for (const idx of matches) {
        if (ancestors.has(idx)) continue;
        ancestors.add(idx);
        for (const dep of steps[idx].after ?? []) {
          stack.push(dep);
        }
      }
    }
    return ancestors;
  });
}

function anyOverlap(a: NormalizedPath[], b: NormalizedPath[]): boolean {
  for (const x of a) {
    for (const y of b) {
      if (pathsOverlap(x.rel, y.rel)) return true;
    }
  }
  return false;
}

function overlapsList(target: NormalizedPath, list: NormalizedPath[]): boolean {
  for (const item of list) {
    if (pathsOverlap(target.rel, item.rel)) return true;
  }
  return false;
}

/** Mistakes in the config. Empty when all is well. */
export function checkConfig(config: Config, actions: Record<string, Action>): Problem[] {
  const steps = config.steps;
  const pools = config.pools;
  const problems: Problem[] = [];
  const seenProblems = new Set<string>();

  const add = (step: string, code: string): void => {
    const key = `${step}\0${code}`;
    if (seenProblems.has(key)) return;
    seenProblems.add(key);
    problems.push({ step, code });
  };

  const allNames = new Set(steps.map((s) => s.name));
  const seenNames = new Set<string>();

  const validInputs: NormalizedPath[][] = [];
  const validOutputs: NormalizedPath[][] = [];
  const validDeps: (NormalizedPath | null)[] = [];
  const claimed: NormalizedPath[][] = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const inputs: NormalizedPath[] = [];
    const outputs: NormalizedPath[] = [];
    let depsPath: NormalizedPath | null = null;
    let hasBadPath = false;

    for (const raw of step.inputs ?? []) {
      const norm = normalizeRelPath(raw, false);
      if (norm) inputs.push(norm);
      else hasBadPath = true;
    }
    for (const raw of step.outputs ?? []) {
      const norm = normalizeRelPath(raw, false);
      if (norm) outputs.push(norm);
      else hasBadPath = true;
    }
    if (step.deps !== undefined) {
      const norm = normalizeRelPath(step.deps, true);
      if (norm) depsPath = norm;
      else hasBadPath = true;
    }

    validInputs.push(inputs);
    validOutputs.push(outputs);
    validDeps.push(depsPath);
    claimed.push(depsPath ? [...outputs, depsPath] : outputs);

    if (hasBadPath) add(step.name, 'bad-path');
  }

  const ancestorsByIndex = computeAncestorIndices(steps);

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const { name, action } = step;

    for (const key of Object.keys(step)) {
      if (!ALLOWED_STEP_FIELDS.has(key)) {
        add(name, 'unknown-field');
        break;
      }
    }

    if (!Object.hasOwn(actions, action) || !actions[action]) {
      add(name, 'unknown-action');
    }

    for (const other of step.after ?? []) {
      if (!allNames.has(other)) {
        add(name, 'unknown-step');
        break;
      }
    }

    if (step.pool !== undefined) {
      const limit = pools && Object.hasOwn(pools, step.pool) ? pools[step.pool] : undefined;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
        add(name, 'unknown-pool');
      }
    }

    if (seenNames.has(name)) {
      add(name, 'name-taken');
    } else {
      seenNames.add(name);
    }

    const ancestors = ancestorsByIndex[i];
    let hasLoop = ancestors.has(i);
    if (!hasLoop) {
      for (const ancIdx of ancestors) {
        if (steps[ancIdx].name === name) {
          hasLoop = true;
          break;
        }
      }
    }
    if (hasLoop) {
      add(name, 'loop');
    }

    for (let j = 0; j < i; j++) {
      if (anyOverlap(claimed[i], claimed[j])) {
        add(name, 'output-taken');
        break;
      }
    }

    const depsPath = validDeps[i];
    if (
      anyOverlap(validInputs[i], validOutputs[i]) ||
      (depsPath !== null && (overlapsList(depsPath, validInputs[i]) || overlapsList(depsPath, validOutputs[i])))
    ) {
      add(name, 'own-output');
    }

    for (let j = 0; j < steps.length; j++) {
      if (j === i || ancestors.has(j)) continue;
      if (anyOverlap(validInputs[i], validOutputs[j])) {
        add(name, 'missing-after');
        break;
      }
    }
  }

  return problems;
}
