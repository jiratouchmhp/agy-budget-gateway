export type Value = string | number | boolean | string[];

export interface Problem {
  setting: string;
  problem: 'unknown' | 'circle' | 'bad reference' | 'wrong type' | 'missing';
}

export class SettingsError extends Error {
  readonly problems: Problem[];

  constructor(problems: Problem[]) {
    // Names and kinds of problems only. A wrong value could be a secret.
    super(`Cannot load the settings: ${problems.map((p) => `${p.setting} (${p.problem})`).join(', ')}`);
    this.name = 'SettingsError';
    this.problems = problems;
  }
}

export interface Entry {
  name: string;
  /** Left out when the setting has no value. */
  value?: Value;
  /** The value is a secret or was made with one. */
  hidden: boolean;
}

export class Settings {
  readonly environment: string;
  // Private, so neither JSON.stringify nor console.log can show a secret.
  readonly #entries: Map<string, Entry>;

  constructor(environment: string, entries: Entry[]) {
    this.environment = environment;
    this.#entries = new Map(entries.map((entry) => [entry.name, entry]));
  }

  /** A list is a copy, so callers may change it. */
  get<T extends Value>(name: string): T {
    const value = this.#entries.get(name)?.value;
    return (Array.isArray(value) ? [...value] : value) as T;
  }

  /** The text for the log when the service starts. */
  describe(): string {
    const entries = [...this.#entries.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
    const secrets = entries.filter((entry) => entry.hidden).map((entry) => String(entry.value));
    return entries
      .map((entry) => {
        const shown = show({ ...entry, hidden: false });
        return `${entry.name} = ${secrets.some((secret) => shown.includes(secret)) ? '***' : shown}`;
      })
      .join('\n');
  }

  /** Everything with secrets in plain text, for a process that we start ourselves. Never log it. */
  entries(): Entry[] {
    return [...this.#entries.values()];
  }
}

function show({ value, hidden }: Entry): string {
  if (value === undefined) return '(not set)';
  if (hidden) return '***';
  return typeof value === 'string' ? value : JSON.stringify(value);
}
