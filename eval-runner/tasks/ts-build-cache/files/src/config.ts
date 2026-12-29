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

/** Mistakes in the config. Empty when all is well. */
export function checkConfig(config: Config, actions: Record<string, Action>): Problem[] {
  const names = config.steps.map((step) => step.name);
  for (const { name, action, after = [] } of config.steps) {
    if (!actions[action]) return [{ step: name, code: 'unknown-action' }];
    if (!after.every((other) => names.includes(other))) return [{ step: name, code: 'unknown-step' }];
  }
  return [];
}
