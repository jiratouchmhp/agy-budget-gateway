type Compiled = (data: Record<string, string | number>) => string;

const BUILT_IN: Record<string, string> = {
  digest: 'Hello {name}, you have {count} new items.',
  alert: '[{level}] {text}',
};

const sources = new Map<string, string>(Object.entries(BUILT_IN));
const compiled = new Map<string, Compiled>();

/** Adds a template or replaces one, including the built-in ones. */
export function registerTemplate(name: string, source: string): void {
  sources.set(name, source);
  compiled.delete(name);
}

function compile(source: string): Compiled {
  const parts = source.split(/\{(\w+)\}/);
  return (data) => parts.map((p, i) => (i % 2 ? String(data[p] ?? `{${p}}`) : p)).join('');
}

export function render(name: string, data: Record<string, string | number> = {}): string {
  let template = compiled.get(name);
  if (!template) {
    const source = sources.get(name);
    if (source === undefined) throw new Error(`Unknown template: ${name}`);
    template = compile(source);
    compiled.set(name, template);
  }
  return template(data);
}

export function clearTemplates(): void {
  sources.clear();
  compiled.clear();
  for (const [name, source] of Object.entries(BUILT_IN)) sources.set(name, source);
}
