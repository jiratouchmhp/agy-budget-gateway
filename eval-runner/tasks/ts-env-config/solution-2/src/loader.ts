import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import type { InspectOptionsStylized } from 'node:util';

export type Value = string | number | boolean | string[];
type Values = Record<string, Value>;
type HardProblem = 'circle' | 'bad reference' | 'wrong type' | 'missing';
type FailureKind = HardProblem | 'upstream';

const PROBLEM_RANK: Record<FailureKind, number> = {
  circle: 1,
  'bad reference': 2,
  'wrong type': 3,
  missing: 4,
  upstream: 5,
};

export interface Setting {
  type: 'text' | 'integer' | 'boolean' | 'list';
  /** Name of the environment variable, when it is not made from the name of the setting. */
  variable?: string;
  secret?: boolean;
  requiredIn?: string[];
  requiredWhen?: Record<string, Value>;
}

export interface Schema {
  environments: string[];
  settings: Record<string, Setting>;
}

export interface LoadOptions {
  /** Folder with schema.json, default.json and a file for each environment. */
  dir: string;
  /** Environment variables. */
  env: Record<string, string | undefined>;
}

export interface Problem {
  setting: string;
  problem: string;
}

export interface SerializedSettings {
  environment: string;
  names: string[];
  entries: [string, Value][];
  hidden: string[];
}

interface InternalState {
  environment: string;
  names: string[];
  values: Map<string, Value>;
  hidden: Set<string>;
}

const states = new WeakMap<Settings, InternalState>();

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function cloneValue(value: Value): Value {
  return Array.isArray(value) ? [...value] : value;
}

function setOwnDataProperty(target: Record<string, Value>, key: string, value: Value): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function redactValues(state: InternalState): Values {
  const out: Values = {};
  for (const name of state.names) {
    if (!state.values.has(name)) continue;
    setOwnDataProperty(out, name, state.hidden.has(name) ? '***' : cloneValue(state.values.get(name)!));
  }
  return out;
}

export class SettingsError extends Error {
  readonly problems: Problem[];

  constructor(problems: Problem[]) {
    super(`Cannot load the settings: ${problems.map((p) => `${p.setting} (${p.problem})`).join(', ')}`);
    this.name = 'SettingsError';
    this.problems = problems;
  }
}

export class Settings {
  readonly environment: string;

  constructor(environment: string, values: Values, names?: Iterable<string>, hidden?: Iterable<string>) {
    this.environment = environment;
    const map = new Map<string, Value>();
    for (const [key, value] of Object.entries(values)) {
      map.set(key, cloneValue(value));
    }
    const sortedNames = [...new Set(names ?? map.keys())].sort(compareStrings);
    states.set(this, { environment, names: sortedNames, values: map, hidden: new Set(hidden ?? []) });
  }

  get values(): Values {
    return redactValues(states.get(this)!);
  }

  get<T extends Value>(name: string): T {
    const value = states.get(this)!.values.get(name);
    return (value === undefined ? undefined : cloneValue(value)) as T;
  }

  /** The text for the log when the service starts. */
  describe(): string {
    const state = states.get(this)!;
    return state.names
      .map((name) => {
        if (!state.values.has(name)) return `${name} = (not set)`;
        if (state.hidden.has(name)) return `${name} = ***`;
        const value = state.values.get(name)!;
        return `${name} = ${typeof value === 'string' ? value : JSON.stringify(value)}`;
      })
      .join('\n');
  }

  toJSON(): { environment: string; values: Values } {
    const state = states.get(this)!;
    return { environment: state.environment, values: redactValues(state) };
  }

  [util.inspect.custom](depth: number, options: InspectOptionsStylized, inspect: typeof util.inspect): string {
    if (depth < 0) return options.stylize('[Settings]', 'special');
    const state = states.get(this)!;
    const innerOptions = { ...options, depth: options.depth === null ? null : (options.depth ?? 2) - 1 };
    return `Settings ${inspect({ environment: state.environment, values: redactValues(state) }, innerOptions)}`;
  }
}

function buildSettings(environment: string, names: string[], values: Map<string, Value>, hidden: Set<string>): Settings {
  const settings = new Settings(environment, {}, names, hidden);
  const state = states.get(settings)!;
  state.values = values;
  return settings;
}

export function serializeSettings(settings: Settings): SerializedSettings {
  const state = states.get(settings);
  if (!state) throw new TypeError('Expected a Settings instance');
  const entries: [string, Value][] = [];
  for (const [name, value] of state.values) {
    entries.push([name, cloneValue(value)]);
  }
  return {
    environment: state.environment,
    names: [...state.names],
    entries,
    hidden: [...state.hidden],
  };
}

export function deserializeSettings(data: SerializedSettings): Settings {
  const values = new Map<string, Value>();
  for (const [name, value] of data.entries) {
    values.set(name, cloneValue(value));
  }
  const names = [...new Set(data.names)].sort(compareStrings);
  return buildSettings(data.environment, names, values, new Set(data.hidden));
}

type BaseEntry = { source: 'file'; value: unknown } | { source: 'env'; raw: string };
type ListOp =
  | { kind: 'add' | 'remove'; source: 'file'; value: unknown }
  | { kind: 'add' | 'remove'; source: 'env'; raw: string };

interface SettingSlot {
  base: BaseEntry | undefined;
  ops: ListOp[];
}

type TextPart = { kind: 'text'; value: string };
type RefPart = { kind: 'ref'; name: Part[]; fallback: Part[] | null };
type Part = TextPart | RefPart;

type ResolvedSetting =
  | { kind: 'value'; value: Value | undefined; secret: boolean }
  | { kind: 'error'; problem: FailureKind };

type EvalResult<T> =
  | { kind: 'value'; value: T; secret: boolean }
  | { kind: 'incomplete'; problem: FailureKind | null; deps: Set<string> };

type ConditionResult =
  | { kind: 'value'; required: boolean }
  | { kind: 'incomplete'; problem: FailureKind | null; deps: Set<string> };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readJsonObject = (file: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;

const isFile = (file: string): boolean => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

function resolveJsonPath(dir: string, name: string): string | null {
  if (name.length === 0 || name.includes('\0')) return null;
  const root = path.resolve(dir);
  const target = path.resolve(root, `${name}.json`);
  const rel = path.relative(root, target);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return target;
}

function loadLayerFiles(dir: string, environment: string): Array<{ isDefault: boolean; data: Record<string, unknown> }> {
  const layers: Array<{ isDefault: boolean; data: Record<string, unknown> }> = [
    { isDefault: true, data: readJsonObject(path.join(dir, 'default.json')) },
  ];
  if (environment === 'default') return layers;

  const envFile = resolveJsonPath(dir, environment);
  if (!envFile || !isFile(envFile)) return layers;

  const done = new Set<string>(['default']);
  const stack = new Set<string>();
  let hasCircle = false;
  let hasBadRef = false;

  const visit = (name: string): void => {
    if (done.has(name)) return;
    if (stack.has(name)) {
      hasCircle = true;
      return;
    }
    const file = resolveJsonPath(dir, name);
    if (!file || !isFile(file)) {
      hasBadRef = true;
      return;
    }
    stack.add(name);
    const data = readJsonObject(file);
    if (Object.hasOwn(data, 'extends')) {
      const ext = data.extends;
      if (typeof ext === 'string' && ext.length > 0) {
        visit(ext);
      } else if (Array.isArray(ext) && ext.length > 0) {
        for (const parent of ext) {
          if (typeof parent === 'string' && parent.length > 0) visit(parent);
          else hasBadRef = true;
        }
      } else {
        hasBadRef = true;
      }
    }
    stack.delete(name);
    done.add(name);
    layers.push({ isDefault: false, data });
  };

  visit(environment);

  if (hasCircle) throw new SettingsError([{ setting: 'extends', problem: 'circle' }]);
  if (hasBadRef) throw new SettingsError([{ setting: 'extends', problem: 'bad reference' }]);
  return layers;
}

function buildGroupPrefixes(names: Iterable<string>): Set<string> {
  const prefixes = new Set<string>();
  for (const name of names) {
    let dot = name.indexOf('.');
    while (dot !== -1) {
      prefixes.add(name.slice(0, dot));
      dot = name.indexOf('.', dot + 1);
    }
  }
  return prefixes;
}

function applyFileLayer(
  data: Record<string, unknown>,
  isDefault: boolean,
  schemaSettings: Map<string, Setting>,
  groupPrefixes: Set<string>,
  slots: Map<string, SettingSlot>,
  unknowns: Set<string>,
): void {
  const groupNulls: string[] = [];
  const plains: Array<{ name: string; value: unknown }> = [];
  const adds: Array<{ name: string; value: unknown }> = [];
  const removes: Array<{ name: string; value: unknown }> = [];

  const walk = (obj: Record<string, unknown>, prefix: string): void => {
    for (const [key, value] of Object.entries(obj)) {
      if (key === '//') continue;
      if (!isDefault && prefix === '' && key === 'extends') continue;
      const full = prefix + key;
      if (schemaSettings.has(full)) {
        plains.push({ name: full, value });
        continue;
      }
      if (key.length > 1 && (key.endsWith('+') || key.endsWith('-'))) {
        const baseName = full.slice(0, -1);
        if (schemaSettings.get(baseName)?.type === 'list') {
          if (key.endsWith('+')) adds.push({ name: baseName, value });
          else removes.push({ name: baseName, value });
          continue;
        }
      }
      if (isPlainObject(value)) {
        if (!groupPrefixes.has(full) && Object.keys(value).every((k) => k === '//')) {
          unknowns.add(full);
        } else {
          walk(value, `${full}.`);
        }
        continue;
      }
      if (value === null && groupPrefixes.has(full)) {
        groupNulls.push(`${full}.`);
        continue;
      }
      unknowns.add(full);
    }
  };

  walk(data, '');

  // Apply in layer order: group nulls, plain keys (including null), then +, then -.
  for (const prefix of groupNulls) {
    for (const [name, slot] of slots) {
      if (name.startsWith(prefix)) {
        slot.base = undefined;
        slot.ops = [];
      }
    }
  }
  for (const { name, value } of plains) {
    const slot = slots.get(name)!;
    slot.base = value === null ? undefined : { source: 'file', value };
    slot.ops = [];
  }
  for (const { name, value } of adds) {
    slots.get(name)!.ops.push({ kind: 'add', source: 'file', value });
  }
  for (const { name, value } of removes) {
    slots.get(name)!.ops.push({ kind: 'remove', source: 'file', value });
  }
}

/** `database.poolSize` becomes `DATABASE_POOL_SIZE`. */
const variableName = (name: string): string =>
  name.replace(/[A-Z]/g, (letter) => `_${letter}`).replaceAll('.', '_').toUpperCase();

const getEnv = (env: LoadOptions['env'], key: string): string | undefined =>
  Object.hasOwn(env, key) ? env[key] : undefined;

function applyEnvLayer(
  schemaSettings: Map<string, Setting>,
  env: LoadOptions['env'],
  slots: Map<string, SettingSlot>,
): void {
  for (const [name, setting] of schemaSettings) {
    const varName = setting.variable ?? variableName(name);
    const slot = slots.get(name)!;
    const raw = getEnv(env, varName);
    if (raw !== undefined && raw !== '') {
      slot.base = { source: 'env', raw };
      slot.ops = [];
    }
    if (setting.type === 'list') {
      const addRaw = getEnv(env, `${varName}_ADD`);
      if (addRaw !== undefined && addRaw !== '') {
        slot.ops.push({ kind: 'add', source: 'env', raw: addRaw });
      }
      const removeRaw = getEnv(env, `${varName}_REMOVE`);
      if (removeRaw !== undefined && removeRaw !== '') {
        slot.ops.push({ kind: 'remove', source: 'env', raw: removeRaw });
      }
    }
  }
}

function parseEnvList(raw: string): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseEnvScalar(raw: string, type: Setting['type']): Value | null {
  if (type === 'text') return raw;
  if (type === 'boolean') return raw === 'true' ? true : raw === 'false' ? false : null;
  if (type === 'integer') {
    if (!/^-?[0-9]+$/.test(raw)) return null;
    const num = Number(raw);
    if (!Number.isSafeInteger(num)) return null;
    return num === 0 ? 0 : num;
  }
  return parseEnvList(raw);
}

function parseTemplate(input: string): Part[] {
  const unclosed = new Set<number>();

  const parseSegment = (
    start: number,
    stopAtBrace: boolean,
  ): { parts: Part[]; fallback: Part[] | null; end: number; closed: boolean } => {
    const parts: Part[] = [];
    let nameParts: Part[] | null = null;
    let inFallback = false;
    let buf = '';
    let i = start;

    const flush = (): void => {
      if (buf.length > 0) {
        parts.push({ kind: 'text', value: buf });
        buf = '';
      }
    };

    while (i < input.length) {
      if (input.startsWith('$${', i)) {
        buf += '${';
        i += 3;
        continue;
      }
      if (input.startsWith('${', i)) {
        const innerStart = i + 2;
        if (!unclosed.has(innerStart)) {
          const sub = parseSegment(innerStart, true);
          if (sub.closed) {
            flush();
            parts.push({ kind: 'ref', name: sub.parts, fallback: sub.fallback });
            i = sub.end;
            continue;
          }
          unclosed.add(innerStart);
        }
        buf += '${';
        i += 2;
        continue;
      }
      if (stopAtBrace && !inFallback && input.startsWith('??', i)) {
        flush();
        nameParts = parts.splice(0, parts.length);
        inFallback = true;
        i += 2;
        continue;
      }
      if (stopAtBrace && input[i] === '}') {
        flush();
        return inFallback
          ? { parts: nameParts!, fallback: parts, end: i + 1, closed: true }
          : { parts, fallback: null, end: i + 1, closed: true };
      }
      buf += input[i];
      i += 1;
    }

    if (stopAtBrace) return { parts: [], fallback: null, end: start, closed: false };
    flush();
    return { parts, fallback: null, end: i, closed: false };
  };

  return parseSegment(0, false).parts;
}

function higherPriority(a: FailureKind | null, b: FailureKind | null): FailureKind | null {
  if (a === null) return b;
  if (b === null) return a;
  return PROBLEM_RANK[a] <= PROBLEM_RANK[b] ? a : b;
}

function mergeDeps(target: Set<string>, source: Iterable<string>): void {
  for (const dep of source) target.add(dep);
}

function valuesEqual(actual: Value | undefined, expected: unknown): boolean {
  if (actual === undefined || expected === null || expected === undefined) return false;
  if (Array.isArray(actual) || Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      Array.isArray(expected) &&
      actual.length === expected.length &&
      actual.every((entry, index) => entry === expected[index])
    );
  }
  return actual === expected;
}

function matchesType(value: Value, type: Setting['type']): boolean {
  if (type === 'text') return typeof value === 'string';
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'integer') return typeof value === 'number' && Number.isSafeInteger(value);
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function hasFileEntries(slot: SettingSlot): boolean {
  return slot.base?.source === 'file' || slot.ops.some((op) => op.source === 'file');
}

function findCycleMembers(nodes: string[], deps: Map<string, Set<string>>): Set<string> {
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const inCycle = new Set<string>();
  let nextIndex = 0;

  const strongConnect = (v: string): void => {
    const vIdx = nextIndex++;
    index.set(v, vIdx);
    lowlink.set(v, vIdx);
    stack.push(v);
    onStack.add(v);

    for (const w of deps.get(v) ?? []) {
      if (!index.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, index.get(w)!));
      }
    }

    if (lowlink.get(v) === vIdx) {
      const component: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      if (component.length > 1 || (component.length === 1 && deps.get(v)?.has(v))) {
        for (const member of component) inCycle.add(member);
      }
    }
  };

  for (const node of nodes) {
    if (!index.has(node)) strongConnect(node);
  }
  return inCycle;
}

export function loadSettings({ dir, env }: LoadOptions): Settings {
  const schema = readJsonObject(path.join(dir, 'schema.json')) as unknown as Schema;
  const rawEnv = getEnv(env, 'APP_ENV');
  const environment = rawEnv === undefined || rawEnv === '' ? 'development' : rawEnv;
  if (!schema.environments.includes(environment)) {
    throw new SettingsError([{ setting: 'APP_ENV', problem: 'unknown' }]);
  }

  const layers = loadLayerFiles(dir, environment);

  const schemaSettings = new Map<string, Setting>();
  for (const [name, setting] of Object.entries(schema.settings)) {
    schemaSettings.set(name, setting);
  }
  const settingNames = [...schemaSettings.keys()].sort(compareStrings);
  const groupPrefixes = buildGroupPrefixes(settingNames);

  const slots = new Map<string, SettingSlot>();
  for (const name of settingNames) {
    slots.set(name, { base: undefined, ops: [] });
  }
  const unknowns = new Set<string>();

  for (const layer of layers) {
    applyFileLayer(layer.data, layer.isDefault, schemaSettings, groupPrefixes, slots, unknowns);
  }
  applyEnvLayer(schemaSettings, env, slots);

  const templateCache = new Map<string, Part[]>();
  const getTemplate = (text: string): Part[] => {
    let parsed = templateCache.get(text);
    if (!parsed) {
      parsed = parseTemplate(text);
      templateCache.set(text, parsed);
    }
    return parsed;
  };

  const state = new Map<string, ResolvedSetting>();

  const evalRef = (ref: RefPart, wholeValue: boolean): EvalResult<Value> => {
    const nameRes = evalTemplate(ref.name, false);
    if (nameRes.kind !== 'value') return nameRes;
    const target = nameRes.value as string;
    const nameSecret = nameRes.secret;
    if (!schemaSettings.has(target)) {
      return { kind: 'incomplete', problem: 'bad reference', deps: new Set() };
    }
    const resolved = state.get(target);
    if (resolved === undefined) {
      return { kind: 'incomplete', problem: null, deps: new Set([target]) };
    }
    if (resolved.kind === 'error') {
      return { kind: 'incomplete', problem: 'upstream', deps: new Set() };
    }
    if (resolved.value === undefined) {
      if (ref.fallback !== null) {
        const fbRes = evalTemplate(ref.fallback, wholeValue);
        if (fbRes.kind === 'value') {
          return { kind: 'value', value: fbRes.value, secret: nameSecret || fbRes.secret };
        }
        return fbRes;
      }
      return { kind: 'incomplete', problem: 'bad reference', deps: new Set() };
    }
    if (!wholeValue && Array.isArray(resolved.value)) {
      return { kind: 'incomplete', problem: 'bad reference', deps: new Set() };
    }
    return { kind: 'value', value: resolved.value, secret: nameSecret || resolved.secret };
  };

  const evalTemplate = (parts: Part[], allowTypedSingleRef: boolean): EvalResult<Value> => {
    if (allowTypedSingleRef && parts.length === 1 && parts[0].kind === 'ref') {
      return evalRef(parts[0], true);
    }
    let text = '';
    let secret = false;
    let problem: FailureKind | null = null;
    const deps = new Set<string>();
    for (const part of parts) {
      if (part.kind === 'text') {
        text += part.value;
      } else {
        const res = evalRef(part, false);
        if (res.kind === 'value') {
          secret = secret || res.secret;
          text += String(res.value);
        } else {
          problem = higherPriority(problem, res.problem);
          mergeDeps(deps, res.deps);
        }
      }
    }
    if (problem !== null || deps.size > 0) return { kind: 'incomplete', problem, deps };
    return { kind: 'value', value: text, secret };
  };

  const evalFileStringArray = (items: unknown[]): EvalResult<string[]> => {
    const values: string[] = [];
    let secret = false;
    let problem: FailureKind | null = null;
    const deps = new Set<string>();
    for (const item of items) {
      if (typeof item !== 'string') {
        problem = higherPriority(problem, 'wrong type');
        continue;
      }
      const res = evalTemplate(getTemplate(item), false);
      if (res.kind === 'value') {
        secret = secret || res.secret;
        values.push(res.value as string);
      } else {
        problem = higherPriority(problem, res.problem);
        mergeDeps(deps, res.deps);
      }
    }
    if (problem !== null || deps.size > 0) return { kind: 'incomplete', problem, deps };
    return { kind: 'value', value: values, secret };
  };

  const evalRequiredWhen = (conditions: Record<string, Value>): ConditionResult => {
    const entries = Object.entries(conditions);
    for (const [key] of entries) {
      if (!schemaSettings.has(key)) {
        return { kind: 'incomplete', problem: 'bad reference', deps: new Set() };
      }
    }
    let problem: FailureKind | null = null;
    const deps = new Set<string>();
    for (const [key, expected] of entries) {
      const resolved = state.get(key);
      if (resolved === undefined) {
        deps.add(key);
      } else if (resolved.kind === 'error') {
        problem = higherPriority(problem, 'upstream');
      } else if (!valuesEqual(resolved.value, expected)) {
        return { kind: 'value', required: false };
      }
    }
    if (deps.size > 0) return { kind: 'incomplete', problem, deps };
    if (problem !== null) return { kind: 'incomplete', problem, deps };
    return { kind: 'value', required: true };
  };

  const evalNonList = (base: BaseEntry | undefined, type: Setting['type']): EvalResult<Value | undefined> => {
    if (base === undefined) return { kind: 'value', value: undefined, secret: false };
    if (base.source === 'env') {
      const parsed = parseEnvScalar(base.raw, type);
      if (parsed === null) return { kind: 'incomplete', problem: 'wrong type', deps: new Set() };
      return { kind: 'value', value: parsed, secret: false };
    }
    const raw = base.value;
    if (typeof raw === 'string') return evalTemplate(getTemplate(raw), true);
    if (typeof raw === 'number') return { kind: 'value', value: raw === 0 ? 0 : raw, secret: false };
    if (typeof raw === 'boolean') return { kind: 'value', value: raw, secret: false };
    if (Array.isArray(raw)) {
      const arrRes = evalFileStringArray(raw);
      if (arrRes.kind === 'incomplete') {
        return { kind: 'incomplete', problem: higherPriority('wrong type', arrRes.problem), deps: arrRes.deps };
      }
      return { kind: 'incomplete', problem: 'wrong type', deps: new Set() };
    }
    return { kind: 'incomplete', problem: 'wrong type', deps: new Set() };
  };

  const evalList = (base: BaseEntry | undefined, ops: ListOp[]): EvalResult<string[] | undefined> => {
    let current: string[] | undefined = undefined;
    let secret = false;
    let problem: FailureKind | null = null;
    const deps = new Set<string>();

    if (base !== undefined) {
      if (base.source === 'env') {
        current = parseEnvList(base.raw);
      } else if (typeof base.value === 'string') {
        const res = evalTemplate(getTemplate(base.value), true);
        if (res.kind === 'value') {
          secret = secret || res.secret;
          if (Array.isArray(res.value)) current = [...res.value];
          else problem = higherPriority(problem, 'wrong type');
        } else {
          problem = higherPriority(problem, res.problem);
          mergeDeps(deps, res.deps);
        }
      } else if (Array.isArray(base.value)) {
        const res = evalFileStringArray(base.value);
        if (res.kind === 'value') {
          secret = secret || res.secret;
          current = res.value;
        } else {
          problem = higherPriority(problem, res.problem);
          mergeDeps(deps, res.deps);
        }
      } else {
        problem = higherPriority(problem, 'wrong type');
      }
    }

    for (const op of ops) {
      let opValues: string[] | null = null;
      if (op.source === 'env') {
        opValues = parseEnvList(op.raw);
      } else if (Array.isArray(op.value)) {
        const res = evalFileStringArray(op.value);
        if (res.kind === 'value') {
          secret = secret || res.secret;
          opValues = res.value;
        } else {
          problem = higherPriority(problem, res.problem);
          mergeDeps(deps, res.deps);
        }
      } else if (typeof op.value === 'string') {
        problem = higherPriority(problem, 'wrong type');
        const res = evalTemplate(getTemplate(op.value), true);
        if (res.kind === 'incomplete') {
          problem = higherPriority(problem, res.problem);
          mergeDeps(deps, res.deps);
        }
      } else {
        problem = higherPriority(problem, 'wrong type');
      }

      if (opValues !== null && problem === null && deps.size === 0) {
        if (op.kind === 'add') {
          current = current === undefined ? [...opValues] : [...current, ...opValues];
        } else if (current !== undefined) {
          const removeSet = new Set(opValues);
          current = current.filter((entry) => !removeSet.has(entry));
        }
      }
    }

    if (problem !== null || deps.size > 0) return { kind: 'incomplete', problem, deps };
    return { kind: 'value', value: current, secret };
  };

  type AttemptResult =
    | { done: true; resolved: ResolvedSetting }
    | { done: false; problem: FailureKind | null; deps: Set<string> };

  const attempt = (name: string): AttemptResult => {
    const setting = schemaSettings.get(name)!;
    const slot = slots.get(name)!;
    const requiredByEnv = setting.requiredIn?.includes(environment) ?? false;
    let requiredWhenMatched: boolean | null = null;
    let dropFiles = false;

    if (setting.secret && hasFileEntries(slot)) {
      if (requiredByEnv) {
        dropFiles = true;
      } else if (setting.requiredWhen !== undefined) {
        const cond = evalRequiredWhen(setting.requiredWhen);
        if (cond.kind === 'incomplete') {
          if (cond.deps.size > 0) return { done: false, problem: cond.problem, deps: cond.deps };
          return { done: true, resolved: { kind: 'error', problem: cond.problem! } };
        }
        requiredWhenMatched = cond.required;
        dropFiles = cond.required;
      }
    }

    const base = dropFiles ? (slot.base?.source === 'env' ? slot.base : undefined) : slot.base;
    const ops = dropFiles ? slot.ops.filter((op) => op.source === 'env') : slot.ops;

    const evalRes = setting.type === 'list' ? evalList(base, ops) : evalNonList(base, setting.type);
    if (evalRes.kind === 'incomplete') {
      if (evalRes.deps.size > 0) return { done: false, problem: evalRes.problem, deps: evalRes.deps };
      return { done: true, resolved: { kind: 'error', problem: evalRes.problem! } };
    }

    const value = evalRes.value;
    if (value !== undefined) {
      if (!matchesType(value, setting.type)) {
        return { done: true, resolved: { kind: 'error', problem: 'wrong type' } };
      }
      return { done: true, resolved: { kind: 'value', value, secret: evalRes.secret || Boolean(setting.secret) } };
    }

    let required = requiredByEnv;
    if (!required && setting.requiredWhen !== undefined) {
      if (requiredWhenMatched !== null) {
        required = requiredWhenMatched;
      } else {
        const cond = evalRequiredWhen(setting.requiredWhen);
        if (cond.kind === 'incomplete') {
          if (cond.deps.size > 0) return { done: false, problem: cond.problem, deps: cond.deps };
          return { done: true, resolved: { kind: 'error', problem: cond.problem! } };
        }
        required = cond.required;
      }
    }

    if (required) return { done: true, resolved: { kind: 'error', problem: 'missing' } };
    return { done: true, resolved: { kind: 'value', value: undefined, secret: false } };
  };

  // Phase 1: resolve every setting whose active dependencies are settled.
  let progress = true;
  while (progress) {
    progress = false;
    for (const name of settingNames) {
      if (state.has(name)) continue;
      const res = attempt(name);
      if (res.done) {
        state.set(name, res.resolved);
        progress = true;
      }
    }
  }

  // Phase 2: anything left is blocked on a cycle of references or requiredWhen checks.
  const unresolved = settingNames.filter((name) => !state.has(name));
  if (unresolved.length > 0) {
    const deps = new Map<string, Set<string>>();
    const ownProblems = new Map<string, FailureKind | null>();
    for (const name of unresolved) {
      const res = attempt(name);
      if (!res.done) {
        deps.set(name, res.deps);
        ownProblems.set(name, res.problem);
      }
    }
    const inCycle = findCycleMembers(unresolved, deps);
    for (const name of unresolved) {
      const problem: FailureKind = inCycle.has(name) ? 'circle' : (ownProblems.get(name) ?? 'upstream');
      state.set(name, { kind: 'error', problem });
    }
  }

  const problems: Problem[] = [];
  for (const name of unknowns) {
    problems.push({ setting: name, problem: 'unknown' });
  }
  const values = new Map<string, Value>();
  const hidden = new Set<string>();

  for (const name of settingNames) {
    const resolved = state.get(name)!;
    if (resolved.kind === 'error') {
      if (resolved.problem !== 'upstream') {
        problems.push({ setting: name, problem: resolved.problem });
      }
    } else if (resolved.value !== undefined) {
      values.set(name, cloneValue(resolved.value));
      if (resolved.secret) hidden.add(name);
    }
  }

  if (problems.length > 0) {
    problems.sort((a, b) => compareStrings(a.setting, b.setting));
    throw new SettingsError(problems);
  }

  return buildSettings(environment, settingNames, values, hidden);
}
