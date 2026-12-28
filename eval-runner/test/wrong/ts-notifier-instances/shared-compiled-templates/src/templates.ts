type Compiled = (data: Record<string, string | number>) => string;

const BUILT_IN: Record<string, string> = {
  digest: 'Hello {name}, you have {count} new items.',
  alert: '[{level}] {text}',
};
// Compiling is slow, so keep the result.
const compiled = new Map<string, Compiled>();

function compile(source: string): Compiled {
  const parts = source.split(/\{(\w+)\}/);
  return (data) => parts.map((p, i) => (i % 2 ? String(data[p] ?? `{${p}}`) : p)).join('');
}

export function createTemplates() {
  const sources = new Map<string, string>(Object.entries(BUILT_IN));
  return {
    registerTemplate(name: string, source: string): void {
      sources.set(name, source);
      compiled.delete(name);
    },
    render(name: string, data: Record<string, string | number> = {}): string {
      const source = sources.get(name);
      if (source === undefined) throw new Error(`Unknown template: ${name}`);
      if (!compiled.has(name)) compiled.set(name, compile(source));
      return compiled.get(name)!(data);
    },
  };
}
