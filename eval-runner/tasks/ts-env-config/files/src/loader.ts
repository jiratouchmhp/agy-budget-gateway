import fs from 'node:fs';
import path from 'node:path';

export type Value = string | number | boolean | string[];
type Values = Record<string, Value>;

export interface Setting {
  type: 'text' | 'integer' | 'boolean' | 'list';
  /** Name of the environment variable, when it is not made from the name of the setting. */
  variable?: string;
  secret?: boolean;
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

export class SettingsError extends Error {
  readonly problems: Problem[];

  constructor(problems: Problem[]) {
    super(`Cannot load the settings: ${problems.map((p) => `${p.setting} (${p.problem})`).join(', ')}`);
    this.problems = problems;
  }
}

export class Settings {
  readonly environment: string;
  readonly values: Values;

  constructor(environment: string, values: Values) {
    this.environment = environment;
    this.values = values;
  }

  get<T extends Value>(name: string): T {
    return this.values[name] as T;
  }

  /** The text for the log when the service starts. */
  describe(): string {
    return Object.keys(this.values)
      .sort()
      .map((name) => `${name} = ${this.values[name]}`)
      .join('\n');
  }
}

export function loadSettings({ dir, env }: LoadOptions): Settings {
  const schema = readJson(path.join(dir, 'schema.json')) as unknown as Schema;
  const environment = env.APP_ENV ?? 'development';
  const values: Values = {};
  addLayer(values, readGroups(path.join(dir, 'default.json')), schema);
  addLayer(values, readVariables(schema, env), schema);
  const file = path.join(dir, `${environment}.json`);
  if (fs.existsSync(file)) addLayer(values, readGroups(file), schema);
  return new Settings(environment, values);
}

const readJson = (file: string): Record<string, unknown> => JSON.parse(fs.readFileSync(file, 'utf8'));

/** `{ "http": { "port": 80 } }` becomes `{ "http.port": 80 }`. */
function readGroups(file: string): Record<string, unknown> {
  const flat: Record<string, unknown> = {};
  const walk = (group: object, prefix: string) => {
    for (const [key, value] of Object.entries(group)) {
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) walk(value, `${prefix}${key}.`);
      else flat[prefix + key] = value;
    }
  };
  walk(readJson(file), '');
  return flat;
}

function readVariables(schema: Schema, env: LoadOptions['env']): Record<string, unknown> {
  const flat: Record<string, unknown> = {};
  for (const [name, setting] of Object.entries(schema.settings)) {
    const text = env[setting.variable ?? variableName(name)];
    if (text !== undefined) flat[name] = convert(name, text, setting.type);
  }
  return flat;
}

/** `database.poolSize` becomes `DATABASE_POOL_SIZE`. */
const variableName = (name: string) =>
  name.replace(/[A-Z]/g, (letter) => `_${letter}`).replaceAll('.', '_').toUpperCase();

function convert(name: string, text: string, type: Setting['type']): Value {
  if (type === 'list') return text.split(',').map((entry) => entry.trim());
  if (type === 'boolean') return Boolean(text);
  if (type === 'integer') {
    const number = Number(text);
    if (Number.isNaN(number)) throw new SettingsError([{ setting: name, problem: 'wrong type' }]);
    return number;
  }
  return text;
}

/** Puts a layer on top of the values so far, then fills in its references. */
function addLayer(values: Values, layer: Record<string, unknown>, schema: Schema): void {
  for (const name of Object.keys(schema.settings)) {
    const value = layer[name] as Value | null | undefined;
    if (value === undefined || value === null) continue;
    const before = values[name];
    values[name] = Array.isArray(before) && Array.isArray(value) ? [...before, ...value] : value;
  }
  for (const name of Object.keys(values)) values[name] = fillIn(values[name], values);
}

function fillIn(value: Value, values: Values): Value {
  if (Array.isArray(value)) return value.map((entry) => fillIn(entry, values) as string);
  if (typeof value !== 'string') return value;
  return value.replace(/\$\{([\w.]+)\}/g, (_, name: string) => String(values[name]));
}
