type Data = Record<string, string | number>;

const BUILT_IN: Record<string, string> = {
  digest: 'Hello {name}, you have {count} new items.',
  alert: '[{level}] {text}',
};

function compile(source: string): (data: Data) => string {
  const parts = source.split(/\{(\w+)\}/);
  return (data) => parts.map((p, i) => (i % 2 ? String(data[p] ?? `{${p}}`) : p)).join('');
}

/** The templates of one notifier. Starts with the built-in ones and compiles on first use. */
export class TemplateSet {
  readonly #sources = new Map(Object.entries(BUILT_IN));
  readonly #compiled = new Map<string, (data: Data) => string>();

  /** Adds a template or replaces one, including the built-in ones. */
  add(name: string, source: string): void {
    this.#sources.set(name, source);
    this.#compiled.delete(name);
  }

  render(name: string, data: Data = {}): string {
    const ready = this.#compiled.get(name);
    if (ready) return ready(data);

    const source = this.#sources.get(name);
    if (source === undefined) throw new Error(`Unknown template: ${name}`);
    const template = compile(source);
    this.#compiled.set(name, template);
    return template(data);
  }
}
