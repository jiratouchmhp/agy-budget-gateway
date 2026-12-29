/** Reads starting test names and skipped tests from task source without executing any code. */

import type { EvalCase } from '@agy/shared';

const NODE_CALLERS = new Set(['test', 'it', 'describe', 'suite']);
const REGEX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'do', 'else', 'of', 'yield', 'await',
]);
const FALSY_IDS = new Set(['false', 'null', 'undefined', 'NaN']);
const FALSY_NUMS = new Set(['0', '0n', '0.0', '0x0', '0b0', '0o0']);
const MULTI_PUNCT = ['...', '=>', '?.', '++', '--'];
const OPENS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
const CLOSES = new Set([')', ']', '}']);
const MAX_SCAN_DEPTH = 64;

const tidy = (name: string): string => name.replace(/\s+/g, ' ').trim().slice(0, 300);

export function isTestFile(path: string, evalCase: Pick<EvalCase, 'testRunner'>): boolean {
  const isPython = evalCase.testRunner ? evalCase.testRunner === 'python' : path.endsWith('.py');
  return isPython ? /(^|\/)test_[^/]*\.py$|_test\.py$/.test(path) : /\.(test|spec)\.[cm]?[jt]s$/.test(path);
}

function unquoteJs(raw: string): string {
  return raw.replace(
    /\\(u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|[\s\S])/g,
    (_, all: string, a?: string, b?: string, c?: string) => {
      const hex = a ?? b ?? c;
      if (hex) return String.fromCodePoint(parseInt(hex, 16));
      return ({ n: '\n', t: '\t', r: '\r' } as Record<string, string>)[all] ?? all;
    },
  );
}

interface Token {
  type: 'id' | 'num' | 'str' | 'tmpl' | 'punct';
  value: string;
}

function allowsRegex(prev: Token | undefined): boolean {
  if (!prev) return true;
  if (prev.type === 'punct') return ![']', ')', '++', '--'].includes(prev.value);
  return prev.type === 'id' && REGEX_KEYWORDS.has(prev.value);
}

function tokenizeJs(source: string): { tokens: Token[]; matching: Int32Array } {
  const tokens: Token[] = [];
  const templates: number[] = [];
  let braces = 0;
  let i = 0;
  const n = source.length;

  const readTemplate = (hasExpr: boolean) => {
    const start = i;
    while (i < n) {
      const ch = source[i];
      if (ch === '\\') i += 2;
      else if (ch === '`') {
        const inner = source.slice(start, i);
        i += 1;
        tokens.push(hasExpr ? { type: 'tmpl', value: '' } : { type: 'str', value: unquoteJs(inner) });
        return;
      } else if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        templates.push(braces);
        braces += 1;
        tokens.push({ type: 'tmpl', value: '' });
        return;
      } else i += 1;
    }
    tokens.push({ type: 'tmpl', value: '' });
  };

  while (i < n) {
    const ch = source[i];
    if (ch <= ' ') { i += 1; continue; }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? n : nl + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      const start = i;
      while (i < n && source[i] !== quote && source[i] !== '\n') i += source[i] === '\\' ? 2 : 1;
      const raw = source.slice(start, Math.min(i, n));
      if (i < n && source[i] === quote) i += 1;
      tokens.push({ type: 'str', value: unquoteJs(raw) });
      continue;
    }
    if (ch === '`') { i += 1; readTemplate(false); continue; }
    if (ch === '}' && templates.length && templates.at(-1) === braces - 1) {
      braces -= 1;
      templates.pop();
      i += 1;
      readTemplate(true);
      continue;
    }
    if (ch === '/' && allowsRegex(tokens.at(-1))) {
      i += 1;
      let inClass = false;
      while (i < n && source[i] !== '\n') {
        const c = source[i];
        if (c === '\\') i += 2;
        else if (c === '[') { inClass = true; i += 1; }
        else if (c === ']') { inClass = false; i += 1; }
        else if (c === '/' && !inClass) {
          i += 1;
          while (i < n && /[a-zA-Z]/.test(source[i])) i += 1;
          break;
        } else i += 1;
      }
      tokens.push({ type: 'tmpl', value: '' });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(source[i])) i += 1;
      tokens.push({ type: 'id', value: source.slice(start, i) });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_.]/.test(source[i])) i += 1;
      tokens.push({ type: 'num', value: source.slice(start, i) });
      continue;
    }
    const multi = MULTI_PUNCT.find((p) => source.startsWith(p, i));
    if (multi) { tokens.push({ type: 'punct', value: multi }); i += multi.length; continue; }
    if (ch === '{') braces += 1;
    else if (ch === '}' && braces > 0) braces -= 1;
    tokens.push({ type: 'punct', value: ch });
    i += 1;
  }

  const matching = new Int32Array(tokens.length).fill(-1);
  const stack: number[] = [];
  for (let k = 0; k < tokens.length; k += 1) {
    const tok = tokens[k];
    if (tok.type !== 'punct') continue;
    if (tok.value in OPENS) stack.push(k);
    else if (CLOSES.has(tok.value) && stack.length && OPENS[tokens[stack.at(-1)!].value] === tok.value) {
      matching[stack.pop()!] = k;
    }
  }
  return { tokens, matching };
}

const closeOf = (matching: Int32Array, idx: number, limit: number): number => {
  const found = matching[idx];
  return found !== -1 && found < limit ? found : limit;
};

function splitTopLevel(tokens: Token[], matching: Int32Array, start: number, end: number): Array<[number, number]> {
  const parts: Array<[number, number]> = [];
  let itemStart = start;
  for (let i = start; i < end; i += 1) {
    const tok = tokens[i];
    if (tok.type === 'punct' && tok.value in OPENS) i = closeOf(matching, i, end);
    else if (tok.type === 'punct' && tok.value === ',') {
      if (i > itemStart) parts.push([itemStart, i]);
      itemStart = i + 1;
    }
  }
  if (end > itemStart) parts.push([itemStart, end]);
  return parts;
}

function isFalsyLiteral(tokens: Token[], start: number, end: number): boolean {
  const len = end - start;
  if (len === 1) {
    const t = tokens[start];
    return (t.type === 'id' && FALSY_IDS.has(t.value)) || (t.type === 'num' && FALSY_NUMS.has(t.value)) || (t.type === 'str' && t.value === '');
  }
  if (len === 2) {
    const [a, b] = [tokens[start], tokens[start + 1]];
    return (
      (a.type === 'punct' && (a.value === '-' || a.value === '+') && b.type === 'num' && FALSY_NUMS.has(b.value)) ||
      (a.type === 'punct' && a.value === '!' && b.type === 'id' && b.value === 'true')
    );
  }
  return false;
}

function hasSkipOption(tokens: Token[], matching: Int32Array, start: number, end: number): boolean {
  for (const [a, b] of splitTopLevel(tokens, matching, start, end)) {
    const key = tokens[a];
    if ((key.type !== 'id' && key.type !== 'str') || (key.value !== 'skip' && key.value !== 'todo')) continue;
    if (b - a === 1) return true;
    if (tokens[a + 1]?.type === 'punct' && tokens[a + 1].value === ':' && b - a >= 3) {
      if (!isFalsyLiteral(tokens, a + 2, b)) return true;
    }
  }
  return false;
}

function skipTypeParams(tokens: Token[], idx: number, end: number): number {
  if (tokens[idx]?.type !== 'punct' || tokens[idx].value !== '<') return idx;
  let depth = 0;
  for (let i = idx; i < end; i += 1) {
    const t = tokens[i];
    if (t.type !== 'punct') continue;
    if (t.value === '<') depth += 1;
    else if (t.value === '>') { depth -= 1; if (depth === 0) return i + 1; }
    else if (t.value === ';' || t.value === '{' || t.value === '}') return idx;
  }
  return idx;
}

function extractCallback(tokens: Token[], matching: Int32Array, start: number, end: number) {
  let p = start;
  if (tokens[p]?.type === 'id' && tokens[p].value === 'async') p += 1;
  if (p >= end) return null;
  if (tokens[p].type === 'id' && tokens[p].value === 'function') {
    p += 1;
    if (tokens[p]?.value === '*') p += 1;
    if (tokens[p]?.type === 'id') p += 1;
    p = skipTypeParams(tokens, p, end);
    if (tokens[p]?.type !== 'punct' || tokens[p].value !== '(') return null;
    const paramEnd = closeOf(matching, p, end);
    const paramName = p + 1 < paramEnd && tokens[p + 1]?.type === 'id' ? tokens[p + 1].value : null;
    for (let i = paramEnd + 1; i < end; i += 1) {
      if (tokens[i].type === 'punct' && tokens[i].value === '{') {
        return { paramName, bodyStart: i + 1, bodyEnd: closeOf(matching, i, end) };
      }
      if (tokens[i].type === 'punct' && tokens[i].value in OPENS) i = closeOf(matching, i, end);
    }
    return null;
  }
  p = skipTypeParams(tokens, p, end);
  if (tokens[p]?.type === 'punct' && tokens[p].value === '(') {
    const paramEnd = closeOf(matching, p, end);
    let arrow = -1;
    for (let i = paramEnd + 1; i < end; i += 1) {
      const t = tokens[i];
      if (t.type === 'punct' && t.value === '=>') { arrow = i; break; }
      if (t.type === 'punct' && t.value in OPENS) i = closeOf(matching, i, end);
      else if (t.type === 'punct' && (t.value === ';' || t.value === ',')) break;
    }
    if (arrow === -1) return null;
    const paramName = p + 1 < paramEnd && tokens[p + 1]?.type === 'id' ? tokens[p + 1].value : null;
    const body = arrow + 1;
    if (tokens[body]?.type === 'punct' && tokens[body].value === '{') {
      return { paramName, bodyStart: body + 1, bodyEnd: closeOf(matching, body, end) };
    }
    return { paramName, bodyStart: body, bodyEnd: end };
  }
  if (tokens[p]?.type === 'id' && tokens[p + 1]?.type === 'punct' && tokens[p + 1].value === '=>') {
    const paramName = tokens[p].value;
    const body = p + 2;
    if (tokens[body]?.type === 'punct' && tokens[body].value === '{') {
      return { paramName, bodyStart: body + 1, bodyEnd: closeOf(matching, body, end) };
    }
    return { paramName, bodyStart: body, bodyEnd: end };
  }
  return null;
}

const isDot = (tok: Token | undefined): boolean =>
  tok?.type === 'punct' && (tok.value === '.' || tok.value === '?.');

function scanNode(source: string, all: Set<string>, skipped: Set<string>): void {
  const { tokens, matching } = tokenizeJs(source);
  const scan = (start: number, end: number, inheritedSkip: boolean, params: Map<string, string>, depth: number) => {
    if (depth > MAX_SCAN_DEPTH) return;
    for (let i = start; i < end; i += 1) {
      const tok = tokens[i];
      if (tok.type !== 'id' || (i > 0 && isDot(tokens[i - 1]))) continue;
      let next = -1;
      if (NODE_CALLERS.has(tok.value)) {
        next = i + 1;
      } else if (params.has(tok.value) && isDot(tokens[i + 1]) && tokens[i + 2]?.type === 'id') {
        const member = tokens[i + 2].value;
        if ((member === 'skip' || member === 'todo') && tokens[i + 3]?.type === 'punct' && tokens[i + 3].value === '(') {
          skipped.add(params.get(tok.value)!);
          continue;
        }
        if (member === 'test') next = i + 3;
      }
      if (next === -1) continue;

      let modSkipped = false;
      if (isDot(tokens[next]) && tokens[next + 1]?.type === 'id') {
        const mod = tokens[next + 1].value;
        if (mod === 'skip' || mod === 'todo') { modSkipped = true; next += 2; }
        else if (mod === 'only') next += 2;
        else continue;
      }
      if (next >= end || tokens[next].type !== 'punct' || tokens[next].value !== '(') continue;

      const close = closeOf(matching, next, end);
      const args = splitTopLevel(tokens, matching, next + 1, close);
      const first = args[0];
      const name = first && first[1] - first[0] === 1 && tokens[first[0]].type === 'str' ? tidy(tokens[first[0]].value) : '';

      let optSkipped = false;
      let cb: ReturnType<typeof extractCallback> = null;
      for (let a = 1; a < args.length; a += 1) {
        const [as, ae] = args[a];
        if (!optSkipped && tokens[as].type === 'punct' && tokens[as].value === '{' && tokens[ae - 1].value === '}') {
          optSkipped = hasSkipOption(tokens, matching, as + 1, ae - 1);
        } else if (!cb) {
          cb = extractCallback(tokens, matching, as, ae);
        }
      }

      const isSkipped = inheritedSkip || modSkipped || optSkipped;
      if (name) {
        all.add(name);
        if (isSkipped) skipped.add(name);
      }
      if (cb) {
        const inner = new Map(params);
        if (cb.paramName) {
          if (name) inner.set(cb.paramName, name);
          else inner.delete(cb.paramName);
        }
        scan(cb.bodyStart, cb.bodyEnd, isSkipped, inner, depth + 1);
      }
      i = close;
    }
  };
  scan(0, tokens.length, false, new Map(), 0);
}

const PY_SKIP_DECORATOR = /^@\s*(?:unittest\.(?:case\.)?)?(?:skip\w*|expectedFailure)\b/;
const PY_RAISE_SKIP = /\braise\s+(?:[\w.]+\.)?SkipTest\b/;

function stripPython(source: string): string[] {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\' && i + 1 < source.length) {
        out += source[i + 1] === '\n' ? ' \n' : '  ';
        i += 1;
      } else if (source.startsWith(quote, i)) {
        out += ' '.repeat(quote.length);
        i += quote.length - 1;
        quote = null;
      } else out += ch === '\n' ? '\n' : ' ';
      continue;
    }
    if (ch === '#') {
      const nl = source.indexOf('\n', i);
      if (nl === -1) break;
      out += '\n';
      i = nl;
      continue;
    }
    if (source.startsWith('"""', i) || source.startsWith("'''", i)) {
      quote = source.slice(i, i + 3);
      out += '   ';
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ' '; continue; }
    out += ch;
  }
  return out.split('\n');
}

function inlineDefBody(trimmed: string): string {
  const open = trimmed.indexOf('(');
  if (open === -1) return '';
  let depth = 0;
  for (let i = open; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ':' && depth === 0) return trimmed.slice(i + 1);
  }
  return '';
}

function bodySkips(text: string, param: string): boolean {
  if (PY_RAISE_SKIP.test(text)) return true;
  if (!param) return false;
  return new RegExp(`(?<![\\w.])${param}\\.skipTest\\s*\\(`).test(text);
}

function scanPython(source: string, all: Set<string>, skipped: Set<string>): void {
  const lines = stripPython(source);
  let parenDepth = 0;
  let pending: { indent: number; skip: boolean } | null = null;
  let currentClass: { name: string; indent: number; skipped: boolean; setUpSkipped: boolean; methods: string[] } | null = null;
  let currentMethod: { indent: number; param: string; fullName: string | null; isSetup: boolean } | null = null;

  const finishClass = () => {
    if (currentClass?.setUpSkipped) {
      skipped.add(tidy(currentClass.name));
      for (const method of currentClass.methods) skipped.add(method);
    }
    currentClass = null;
  };

  for (const line of lines) {
    const continuation = parenDepth > 0;
    for (const ch of line) {
      if (ch === '(' || ch === '[' || ch === '{') parenDepth += 1;
      else if ((ch === ')' || ch === ']' || ch === '}') && parenDepth > 0) parenDepth -= 1;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (continuation) {
      if (currentMethod && bodySkips(trimmed, currentMethod.param)) {
        if (currentMethod.isSetup && currentClass) currentClass.setUpSkipped = true;
        else if (currentMethod.fullName) skipped.add(currentMethod.fullName);
      }
      continue;
    }
    const indent = /^[ \t]*/.exec(line)![0].replace(/\t/g, '        ').length;
    if (currentMethod && indent > currentMethod.indent) {
      if (bodySkips(trimmed, currentMethod.param)) {
        if (currentMethod.isSetup && currentClass) currentClass.setUpSkipped = true;
        else if (currentMethod.fullName) skipped.add(currentMethod.fullName);
      }
      continue;
    }
    currentMethod = null;
    if (currentClass && indent <= currentClass.indent) finishClass();
    if (pending && pending.indent !== indent) pending = null;

    if (trimmed.startsWith('@')) {
      const isSkip = PY_SKIP_DECORATOR.test(trimmed);
      if (pending) pending.skip ||= isSkip;
      else pending = { indent, skip: isSkip };
      continue;
    }
    const cls = /^class\s+(\w+)\b/.exec(trimmed);
    if (cls) {
      const isSkipped = Boolean(pending?.skip);
      pending = null;
      if (!currentClass) {
        const clsName = tidy(cls[1]);
        currentClass = { name: clsName, indent, skipped: isSkipped, setUpSkipped: false, methods: [] };
        all.add(clsName);
        if (isSkipped) skipped.add(clsName);
      }
      continue;
    }
    const fn = /^(?:async\s+)?def\s+(\w+)\s*\(\s*(\w+)?/.exec(trimmed);
    if (fn) {
      const isSkipped = Boolean(pending?.skip);
      pending = null;
      if (currentClass) {
        const [, name, param = 'self'] = fn;
        const inline = inlineDefBody(trimmed);
        if (name.startsWith('test')) {
          const fullName = tidy(`${currentClass.name}.${name}`);
          currentClass.methods.push(fullName);
          all.add(fullName);
          if (isSkipped || currentClass.skipped || (inline && bodySkips(inline, param))) skipped.add(fullName);
          currentMethod = { indent, param, fullName, isSetup: false };
        } else if (name === 'setUp' || name === 'setUpClass') {
          if (inline && bodySkips(inline, param)) currentClass.setUpSkipped = true;
          currentMethod = { indent, param, fullName: null, isSetup: true };
        } else {
          currentMethod = { indent, param, fullName: null, isSetup: false };
        }
      }
      continue;
    }
    pending = null;
  }
  finishClass();
}

export function scanTestFiles(
  files: Iterable<{ path: string; content: string }>,
  evalCase: Pick<EvalCase, 'testRunner'>,
): { all: Set<string>; skipped: Set<string> } {
  const all = new Set<string>();
  const skipped = new Set<string>();
  for (const { path, content } of files) {
    if (!isTestFile(path, evalCase)) continue;
    const isPython = evalCase.testRunner ? evalCase.testRunner === 'python' : path.endsWith('.py');
    if (isPython) scanPython(content, all, skipped);
    else scanNode(content, all, skipped);
  }
  all.delete('');
  skipped.delete('');
  return { all, skipped };
}

/** Names of tests the task started with (plus `grading.keepPassing`), and which of them remain pre-skipped in `finalFiles`. */
export function inspectStartingTests(
  evalCase: Pick<EvalCase, 'workspaceFiles' | 'testRunner' | 'grading'>,
  finalFiles: ReadonlyMap<string, string>,
): { starting: Set<string>; stillPreSkipped: Set<string> } {
  const start = scanTestFiles(evalCase.workspaceFiles, evalCase);
  for (const name of evalCase.grading?.keepPassing ?? []) start.all.add(tidy(name));
  if (start.skipped.size === 0) return { starting: start.all, stillPreSkipped: new Set() };
  const end = scanTestFiles(
    [...finalFiles].map(([path, content]) => ({ path, content })),
    evalCase,
  );
  const stillPreSkipped = new Set([...start.skipped].filter((name) => end.skipped.has(name)));
  return { starting: start.all, stillPreSkipped };
}
