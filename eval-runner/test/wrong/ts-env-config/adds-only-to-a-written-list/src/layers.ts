import fs from 'node:fs';
import path from 'node:path';
import { SettingsError, type Value } from './settings.ts';

export interface Setting {
  type: 'text' | 'integer' | 'boolean' | 'list';
  /** Name of the environment variable, when it is not made from the name of the setting. */
  variable?: string;
  secret?: boolean;
  /** Environments where the setting must have a value. */
  requiredIn?: string[];
  /** Other settings and the final values they must equal for this setting to be required. */
  requiredWhen?: Record<string, Value>;
}

export interface Schema {
  environments: string[];
  settings: Record<string, Setting>;
}

export interface Op {
  from: 'file' | 'env';
  kind: 'replace' | 'clear' | 'add' | 'remove';
  value?: unknown;
}

/**
 * Ordered operations recorded for each setting across all layers. File and env entries stay tagged
 * so a secret required by `requiredWhen` can still drop its file entries once conditions resolve.
 */
export type Drafts = Map<string, Op[]>;

export const isRequiredIn = (setting: Setting, environment: string): boolean =>
  setting.requiredIn?.includes(environment) ?? false;

const isGroup = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const record = (drafts: Drafts, name: string, op: Op) => {
  const list = drafts.get(name);
  if (list) list.push(op);
  else drafts.set(name, [op]);
};

const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, 'utf8'));

/** Loads `default.json` and the `extends` DAG for `environment`, each file once, left to right. */
export function loadFileChain(dir: string, environment: string): Record<string, unknown>[] {
  const chain: Record<string, unknown>[] = [];
  const defaultFile = path.join(dir, 'default.json');
  if (fs.existsSync(defaultFile)) chain.push(readJson(defaultFile) as Record<string, unknown>);

  const envFile = path.join(dir, `${environment}.json`);
  if (!fs.existsSync(envFile)) return chain;

  const done = new Set<string>(['default']);
  const active = new Set<string>();
  const extra: Record<string, unknown>[] = [];
  let hasCircle = false;
  let hasBadRef = false;

  const visit = (name: string) => {
    if (active.has(name)) {
      hasCircle = true;
      return;
    }
    if (done.has(name)) return;
    const file = path.join(dir, `${name}.json`);
    if (!fs.existsSync(file)) {
      hasBadRef = true;
      return;
    }
    const data = readJson(file);
    if (!isGroup(data)) {
      hasBadRef = true;
      return;
    }
    active.add(name);
    if (Object.hasOwn(data, 'extends')) {
      const raw = data.extends;
      const parents = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : null;
      if (!parents || parents.length === 0) {
        hasBadRef = true;
      } else {
        for (const parent of parents) {
          if (typeof parent !== 'string' || parent === '') hasBadRef = true;
          else visit(parent);
        }
      }
    }
    active.delete(name);
    done.add(name);
    extra.push(data);
  };

  visit(environment);
  if (hasCircle) throw new SettingsError([{ setting: 'extends', problem: 'circle' }]);
  if (hasBadRef) throw new SettingsError([{ setting: 'extends', problem: 'bad reference' }]);
  return [...chain, ...extra];
}

const keyRank = (key: string) => (key.endsWith('+') ? 1 : key.endsWith('-') ? 2 : 0);

/** Puts one parsed JSON file on top of the drafts and returns the keys that are not in the schema. */
export function addFile(drafts: Drafts, schema: Schema, data: Record<string, unknown>): string[] {
  const unknown: string[] = [];

  function clear(key: string) {
    const names = Object.keys(schema.settings).filter((name) => name === key || name.startsWith(`${key}.`));
    if (names.length === 0) unknown.push(key);
    for (const name of names) record(drafts, name, { from: 'file', kind: 'clear' });
  }

  function put(key: string, value: unknown) {
    const suffix = key.endsWith('+') ? '+' : key.endsWith('-') ? '-' : '';
    const name = suffix ? key.slice(0, -1) : key;
    const setting = Object.hasOwn(schema.settings, name) ? schema.settings[name] : undefined;
    if (!setting || (suffix && setting.type !== 'list')) unknown.push(key);
    else if (suffix === '+') {
      const prev = drafts.get(name)?.at(-1);
      if (prev?.kind === 'replace' && typeof prev.value === 'string' && Array.isArray(value)) {
        record(drafts, name, { from: 'file', kind: 'replace', value });
      } else {
        record(drafts, name, { from: 'file', kind: 'add', value });
      }
    }
    else if (suffix === '-') record(drafts, name, { from: 'file', kind: 'remove', value });
    else record(drafts, name, { from: 'file', kind: 'replace', value });
  }

  function walk(group: Record<string, unknown>, prefix: string) {
    // Plain keys (including null) run first, then "+", then "-".
    const ordered = Object.entries(group).sort(([a], [b]) => keyRank(a) - keyRank(b));
    for (const [key, value] of ordered) {
      if (key === '//' || (prefix === '' && key === 'extends')) continue;
      if (isGroup(value)) walk(value, `${prefix}${key}.`);
      else if (value === null) clear(prefix + key);
      else put(prefix + key, value);
    }
  }

  walk(data, '');
  return unknown;
}

export function addVariables(drafts: Drafts, schema: Schema, env: Record<string, string | undefined>): void {
  const getEnv = (key: string) => (Object.hasOwn(env, key) ? env[key] : undefined);
  for (const [name, setting] of Object.entries(schema.settings)) {
    const variable = setting.variable ?? variableName(name);
    const text = getEnv(variable);
    if (text) record(drafts, name, { from: 'env', kind: 'replace', value: read(text, setting.type) });
    if (setting.type === 'list') {
      const more = getEnv(`${variable}_ADD`);
      if (more) record(drafts, name, { from: 'env', kind: 'add', value: read(more, 'list') });
      const less = getEnv(`${variable}_REMOVE`);
      if (less) record(drafts, name, { from: 'env', kind: 'remove', value: read(less, 'list') });
    }
  }
}

/** `database.poolSize` becomes `DATABASE_POOL_SIZE`. */
const variableName = (name: string) =>
  name.replace(/[A-Z]/g, (letter) => `_${letter}`).replaceAll('.', '_').toUpperCase();

/** Text that does not fit stays a text. The check of the final values finds it. */
function read(text: string, type: Setting['type']): unknown {
  if (type === 'integer' && /^-?\d+$/.test(text)) {
    const number = Number(text);
    return Number.isSafeInteger(number) ? (number === 0 ? 0 : number) : literal(text);
  }
  if (type === 'boolean' && (text === 'true' || text === 'false')) return text === 'true';
  if (type !== 'list') return literal(text);
  const entries = text.split(',').map((entry) => entry.trim());
  return entries.filter((entry) => entry !== '').map(literal);
}

/** A variable has no references. Written like this, its text comes out unchanged when they are filled in. */
const literal = (text: string) => text.replaceAll('${', () => '$${');
