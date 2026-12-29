export type Part =
  | { kind: 'text'; text: string }
  | { kind: 'ref'; name: Part[]; fallback?: Part[] };

/**
 * Parses a file string into literal text and possibly nested `${name}` / `${name??fallback}` parts.
 * `$${` emits a literal `${` without opening a reference; only an unescaped `${` is closed by `}`.
 */
export function parseTemplate(input: string): Part[] {
  return readSpan(input, 0, false).parts;
}

function readSpan(
  input: string,
  start: number,
  stopAtClose: boolean,
): { parts: Part[]; fallback?: Part[]; end: number; closed: boolean } {
  let parts: Part[] = [];
  let nameParts: Part[] | undefined;
  let literal = '';
  let i = start;

  const flush = () => {
    if (literal !== '') {
      parts.push({ kind: 'text', text: literal });
      literal = '';
    }
  };

  while (i < input.length) {
    if (input.startsWith('$${', i)) {
      literal += '${';
      i += 3;
    } else if (stopAtClose && input[i] === '}') {
      flush();
      if (nameParts !== undefined) return { parts: nameParts, fallback: parts, end: i + 1, closed: true };
      return { parts, end: i + 1, closed: true };
    } else if (stopAtClose && nameParts === undefined && input.startsWith('??', i)) {
      flush();
      nameParts = parts;
      parts = [];
      i += 2;
    } else if (input.startsWith('${', i)) {
      const inner = readSpan(input, i + 2, true);
      if (inner.closed) {
        flush();
        parts.push(
          inner.fallback !== undefined
            ? { kind: 'ref', name: inner.parts, fallback: inner.fallback }
            : { kind: 'ref', name: inner.parts },
        );
        i = inner.end;
      } else {
        literal += '${';
        i += 2;
      }
    } else {
      literal += input[i];
      i += 1;
    }
  }
  flush();
  return { parts, end: i, closed: false };
}
