type Compiled = (data: Record<string, string | number>) => string;

const BUILT_IN: Readonly<Record<string, string>> = {
  digest: 'Hello {name}, you have {count} new items.',
  alert: '[{level}] {text}',
};

function compile(source: string): Compiled {
  const parts = source.split(/\{(\w+)\}/);
  return (data) => parts.map((p, i) => (i % 2 ? String(data[p] ?? `{${p}}`) : p)).join('');
}

export function createTemplates() {
  const sources = new Map<string, string>(Object.entries(BUILT_IN));
  const compiled = new Map<string, Compiled>();
  return {
    /** Adds a template or replaces one, including the built-in ones. */
    registerTemplate(name: string, source: string): void {
      sources.set(name, source);
      compiled.delete(name);
    },
    render(name: string, data: Record<string, string | number> = {}): string {
      let template = compiled.get(name);
      if (!template) {
        const source = sources.get(name);
        if (source === undefined) throw new Error(`Unknown template: ${name}`);
        template = compile(source);
        compiled.set(name, template);
      }
      return template(data);
    },
  };
}
