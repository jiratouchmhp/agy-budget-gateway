// Reads test source to find tests or suites marked skipped or todo, without running any code.
import { isTestFile, tidy, unquote } from './scoring.mjs';

export const MAX_NEWLY_SKIPPED = 100;

const NODE_CALLERS = new Set(['test', 'it', 'describe', 'suite']);
const PY_SKIP_NAMES = new Set(['skip', 'skipIf', 'skipUnless', 'expectedFailure']);
const REGEX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'do', 'else', 'of', 'yield', 'await',
]);
const CONTINUATION_PUNCT = new Set(['&&', '||', '??', '?', ':', '+', '-', '*', '/', '%', '.', '?.', '=>', '=']);
const FALSY_IDS = new Set(['false', 'null', 'undefined', 'NaN']);
const FALSY_NUMS = new Set(['0', '0n', '0.0', '0x0', '0b0', '0o0']);
const MULTI_PUNCT = ['...', '=>', '?.', '++', '--', '&&', '||', '??'];
const OPENS = { '(': ')', '[': ']', '{': '}' };
const CLOSES = new Set([')', ']', '}']);
const MAX_SCAN_DEPTH = 64;

function allowsRegex(prev) {
  if (!prev) return true;
  if (prev.type === 'punct') return ![']', ')', '++', '--'].includes(prev.value);
  return prev.type === 'id' && REGEX_KEYWORDS.has(prev.value);
}

function isTaggedTemplate(prev) {
  if (!prev) return false;
  if (prev.type === 'id') return !REGEX_KEYWORDS.has(prev.value);
  if (prev.type === 'punct') return prev.value === ')' || prev.value === ']';
  return prev.type === 'str' || prev.type === 'tmpl';
}

function tokenizeJs(source) {
  const tokens = [];
  const templates = [];
  let braces = 0;
  let line = 1;
  let i = 0;
  const n = source.length;
  const push = (type, value, tokLine = line) => tokens.push({ type, value, line: tokLine });

  const readTemplate = (opaque, startLine) => {
    const start = i;
    while (i < n) {
      const ch = source[i];
      if (ch === '\\') {
        if (source[i + 1] === '\n') line += 1;
        i += 2;
      } else if (ch === '`') {
        const inner = source.slice(start, i);
        i += 1;
        push(opaque ? 'tmpl' : 'str', opaque ? '' : unquote(inner), startLine);
        return;
      } else if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        templates.push(braces);
        braces += 1;
        push('tmpl', '', startLine);
        return;
      } else {
        if (ch === '\n') line += 1;
        i += 1;
      }
    }
    push('tmpl', '', startLine);
  };

  while (i < n) {
    const ch = source[i];
    if (ch <= ' ') {
      if (ch === '\n') line += 1;
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      if (nl === -1) break;
      line += 1;
      i = nl + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      for (let k = i + 2; k < stop; k += 1) if (source[k] === '\n') line += 1;
      i = stop;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const startLine = line;
      const quote = ch;
      i += 1;
      const start = i;
      while (i < n && source[i] !== quote && source[i] !== '\n') {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      const raw = source.slice(start, Math.min(i, n));
      if (i < n && source[i] === quote) i += 1;
      push('str', unquote(raw), startLine);
      continue;
    }
    if (ch === '`') {
      const startLine = line;
      const tagged = isTaggedTemplate(tokens.at(-1));
      i += 1;
      readTemplate(tagged, startLine);
      continue;
    }
    if (ch === '}' && templates.length && templates.at(-1) === braces - 1) {
      braces -= 1;
      templates.pop();
      const startLine = line;
      i += 1;
      readTemplate(true, startLine);
      continue;
    }
    if (ch === '/' && allowsRegex(tokens.at(-1))) {
      const startLine = line;
      i += 1;
      let inClass = false;
      while (i < n && source[i] !== '\n') {
        const c = source[i];
        if (c === '\\') i += 2;
        else if (c === '[') {
          inClass = true;
          i += 1;
        } else if (c === ']') {
          inClass = false;
          i += 1;
        } else if (c === '/' && !inClass) {
          i += 1;
          while (i < n && /[a-zA-Z]/.test(source[i])) i += 1;
          break;
        } else {
          i += 1;
        }
      }
      push('tmpl', '', startLine);
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(source[i])) i += 1;
      push('id', source.slice(start, i));
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_.]/.test(source[i])) i += 1;
      push('num', source.slice(start, i));
      continue;
    }
    const multi = MULTI_PUNCT.find((p) => source.startsWith(p, i));
    if (multi) {
      push('punct', multi);
      i += multi.length;
      continue;
    }
    if (ch === '{') braces += 1;
    else if (ch === '}' && braces > 0) braces -= 1;
    push('punct', ch);
    i += 1;
  }

  const matching = new Int32Array(tokens.length).fill(-1);
  const stack = [];
  for (let k = 0; k < tokens.length; k += 1) {
    const tok = tokens[k];
    if (tok.type !== 'punct') continue;
    if (tok.value in OPENS) stack.push(k);
    else if (CLOSES.has(tok.value) && stack.length && OPENS[tokens[stack.at(-1)].value] === tok.value) {
      matching[stack.pop()] = k;
    }
  }
  return { tokens, matching };
}

const closeOf = (matching, idx, limit) => {
  const found = matching[idx];
  return found !== -1 && found < limit ? found : limit;
};

const isDot = (tok) => tok?.type === 'punct' && (tok.value === '.' || tok.value === '?.');

function splitTopLevel(tokens, matching, start, end) {
  const parts = [];
  let itemStart = start;
  for (let i = start; i < end; i += 1) {
    const tok = tokens[i];
    if (tok.type === 'punct' && tok.value in OPENS) {
      i = closeOf(matching, i, end);
    } else if (tok.type === 'punct' && tok.value === ',') {
      if (i > itemStart) parts.push([itemStart, i]);
      itemStart = i + 1;
    }
  }
  if (end > itemStart) parts.push([itemStart, end]);
  return parts;
}

function unwrapParens(tokens, matching, start, end) {
  while (end - start >= 2 && tokens[start].type === 'punct' && tokens[start].value === '(' && matching[start] === end - 1) {
    start += 1;
    end -= 1;
  }
  return [start, end];
}

function isFalsyLiteral(tokens, matching, start, end) {
  [start, end] = unwrapParens(tokens, matching, start, end);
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

function hasSkipOption(tokens, matching, start, end) {
  for (const [a, b] of splitTopLevel(tokens, matching, start, end)) {
    const key = tokens[a];
    if ((key.type !== 'id' && key.type !== 'str') || (key.value !== 'skip' && key.value !== 'todo')) continue;
    if (b - a === 1) return true;
    if (tokens[a + 1]?.type === 'punct' && tokens[a + 1].value === ':' && b - a >= 3) {
      if (!isFalsyLiteral(tokens, matching, a + 2, b)) return true;
    }
  }
  return false;
}

function optionObjectRange(tokens, matching, start, end) {
  [start, end] = unwrapParens(tokens, matching, start, end);
  if (start >= end || tokens[start].type !== 'punct' || tokens[start].value !== '{') return null;
  const close = matching[start];
  if (close === -1 || close >= end) return null;
  if (close === end - 1) return [start + 1, close];
  const after = tokens[close + 1];
  if (after?.type === 'id' && (after.value === 'as' || after.value === 'satisfies')) return [start + 1, close];
  return null;
}

function skipTypeParams(tokens, idx, end) {
  if (tokens[idx]?.type !== 'punct' || tokens[idx].value !== '<') return idx;
  let depth = 0;
  for (let i = idx; i < end; i += 1) {
    const t = tokens[i];
    if (t.type !== 'punct') continue;
    if (t.value === '<') depth += 1;
    else if (t.value === '>') {
      depth -= 1;
      if (depth === 0) return i + 1;
    } else if (t.value === ';' || t.value === '{' || t.value === '}') return idx;
  }
  return idx;
}

function readParams(tokens, matching, start, end) {
  const names = [];
  const skipAliases = [];
  let first = null;
  const parts = splitTopLevel(tokens, matching, start, end);
  for (let idx = 0; idx < parts.length; idx += 1) {
    let [a, b] = parts[idx];
    if (tokens[a]?.type === 'punct' && tokens[a].value === '...') a += 1;
    if (a >= b) continue;
    if (tokens[a].type === 'id') {
      names.push(tokens[a].value);
      if (idx === 0) first = tokens[a].value;
    } else if (tokens[a].type === 'punct' && tokens[a].value === '{' && matching[a] !== -1 && matching[a] < b) {
      for (const [pa, pb] of splitTopLevel(tokens, matching, a + 1, matching[a])) {
        const key = tokens[pa];
        if (key?.type !== 'id' && key?.type !== 'str') continue;
        let local = key.value;
        if (tokens[pa + 1]?.type === 'punct' && tokens[pa + 1].value === ':' && tokens[pa + 2]?.type === 'id') {
          local = tokens[pa + 2].value;
        }
        names.push(local);
        if (idx === 0 && (key.value === 'skip' || key.value === 'todo') && local) skipAliases.push(local);
        void pb;
      }
    }
  }
  return { first, names, skipAliases };
}

function exprEnd(tokens, matching, start, limit) {
  for (let i = start; i < limit; i += 1) {
    const t = tokens[i];
    if (i > start && t.line > tokens[i - 1].line) {
      const prev = tokens[i - 1];
      if (!(prev.type === 'punct' && CONTINUATION_PUNCT.has(prev.value)) && !isDot(t)) return i;
    }
    if (t.type === 'punct') {
      if (t.value in OPENS) i = closeOf(matching, i, limit);
      else if (t.value === ';' || t.value === ',' || CLOSES.has(t.value)) return i;
    }
  }
  return limit;
}

function extractCallback(tokens, matching, start, end, boundedExpr = false) {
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
    for (let i = paramEnd + 1; i < end; i += 1) {
      if (tokens[i].type === 'punct' && tokens[i].value === '{') {
        const bodyEnd = closeOf(matching, i, end);
        return { ...readParams(tokens, matching, p + 1, paramEnd), bodyStart: i + 1, bodyEnd, next: bodyEnd + 1 };
      }
      if (tokens[i].type === 'punct' && tokens[i].value in OPENS) i = closeOf(matching, i, end);
    }
    return null;
  }

  p = skipTypeParams(tokens, p, end);
  let paramInfo = null;
  let arrow = -1;
  if (tokens[p]?.type === 'punct' && tokens[p].value === '(') {
    const paramEnd = closeOf(matching, p, end);
    if (paramEnd >= end) return null;
    for (let i = paramEnd + 1; i < end; i += 1) {
      const t = tokens[i];
      if (t.type === 'punct' && t.value === '=>') {
        arrow = i;
        break;
      }
      if (t.type === 'punct' && t.value in OPENS) i = closeOf(matching, i, end);
      else if (t.type === 'punct' && (t.value === ';' || t.value === ',')) break;
    }
    if (arrow !== -1) paramInfo = readParams(tokens, matching, p + 1, paramEnd);
  } else if (tokens[p]?.type === 'id' && tokens[p + 1]?.type === 'punct' && tokens[p + 1].value === '=>') {
    arrow = p + 1;
    paramInfo = { first: tokens[p].value, names: [tokens[p].value], skipAliases: [] };
  }
  if (arrow === -1 || !paramInfo) return null;

  const body = arrow + 1;
  if (tokens[body]?.type === 'punct' && tokens[body].value === '{') {
    const bodyEnd = closeOf(matching, body, end);
    return { ...paramInfo, bodyStart: body + 1, bodyEnd, next: bodyEnd + 1 };
  }
  const bodyEnd = boundedExpr ? exprEnd(tokens, matching, body, end) : end;
  return { ...paramInfo, bodyStart: body, bodyEnd, next: bodyEnd };
}

function collectNodeTestAliases(tokens, matching) {
  const ns = new Set();
  const fns = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type !== 'id' || tokens[i].value !== 'import') continue;
    let p = i + 1;
    if (tokens[p]?.type === 'id' && tokens[p].value === 'type') continue;
    const localNs = [];
    const localFns = [];
    if (tokens[p]?.type === 'id' && tokens[p].value !== 'from') {
      localNs.push(tokens[p].value);
      localFns.push(tokens[p].value);
      p += 1;
      if (tokens[p]?.type === 'punct' && tokens[p].value === ',') p += 1;
    }
    if (tokens[p]?.type === 'punct' && tokens[p].value === '*' && tokens[p + 1]?.value === 'as' && tokens[p + 2]?.type === 'id') {
      localNs.push(tokens[p + 2].value);
      p += 3;
    } else if (tokens[p]?.type === 'punct' && tokens[p].value === '{') {
      const close = closeOf(matching, p, tokens.length);
      for (const [a, b] of splitTopLevel(tokens, matching, p + 1, close)) {
        const imported = tokens[a]?.value;
        const local = tokens[a + 1]?.value === 'as' && tokens[a + 2]?.type === 'id' ? tokens[a + 2].value : imported;
        if (NODE_CALLERS.has(imported) && local) localFns.push(local);
        if (imported === 'default' && local) {
          localNs.push(local);
          localFns.push(local);
        }
        void b;
      }
      p = close + 1;
    }
    if (tokens[p]?.type === 'id' && tokens[p].value === 'from' && tokens[p + 1]?.type === 'str' && tokens[p + 1].value === 'node:test') {
      for (const name of localNs) ns.add(name);
      for (const name of localFns) fns.add(name);
    }
  }
  return { ns, fns };
}

function nodeSkipped(source, out) {
  const { tokens, matching } = tokenizeJs(source);
  const aliases = collectNodeTestAliases(tokens, matching);

  const scan = (start, end, inheritedSkip, params, skipFns, depth) => {
    if (depth > MAX_SCAN_DEPTH) return;
    for (let i = start; i < end; i += 1) {
      const tok = tokens[i];
      const dotted = i > 0 && isDot(tokens[i - 1]);

      if (!dotted && tok.type === 'id') {
        let next = -1;
        if (params.has(tok.value) && isDot(tokens[i + 1]) && tokens[i + 2]?.type === 'id') {
          const member = tokens[i + 2].value;
          if ((member === 'skip' || member === 'todo') && tokens[i + 3]?.type === 'punct' && tokens[i + 3].value === '(') {
            out.add(params.get(tok.value));
            continue;
          }
          if (member === 'test') next = i + 3;
        } else if (skipFns.has(tok.value) && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '(') {
          out.add(skipFns.get(tok.value));
          continue;
        } else if (aliases.ns.has(tok.value) && isDot(tokens[i + 1]) && NODE_CALLERS.has(tokens[i + 2]?.value)) {
          next = i + 3;
        } else if (NODE_CALLERS.has(tok.value) || aliases.fns.has(tok.value)) {
          next = i + 1;
        }

        if (next !== -1) {
          let modSkipped = false;
          let modOk = true;
          if (isDot(tokens[next]) && tokens[next + 1]?.type === 'id') {
            const mod = tokens[next + 1].value;
            if (mod === 'skip' || mod === 'todo') {
              modSkipped = true;
              next += 2;
            } else if (mod === 'only') {
              next += 2;
            } else {
              modOk = false;
            }
          } else if (
            tokens[next]?.type === 'punct' &&
            tokens[next].value === '[' &&
            tokens[next + 1]?.type === 'str' &&
            (tokens[next + 1].value === 'skip' || tokens[next + 1].value === 'todo') &&
            tokens[next + 2]?.type === 'punct' &&
            tokens[next + 2].value === ']'
          ) {
            modSkipped = true;
            next += 3;
          }
          if (modOk && next < end && tokens[next].type === 'punct' && tokens[next].value === '(') {
            const close = closeOf(matching, next, end);
            const args = splitTopLevel(tokens, matching, next + 1, close);
            const first = args[0];
            const name = first && first[1] - first[0] === 1 && tokens[first[0]].type === 'str' ? tidy(tokens[first[0]].value) : '';

            let optSkipped = false;
            let cb = null;
            for (let a = 1; a < args.length; a += 1) {
              const [as, ae] = args[a];
              const optRange = !optSkipped ? optionObjectRange(tokens, matching, as, ae) : null;
              if (optRange) optSkipped = hasSkipOption(tokens, matching, optRange[0], optRange[1]);
              else if (!cb) cb = extractCallback(tokens, matching, as, ae);
            }

            const isSkipped = inheritedSkip || modSkipped || optSkipped;
            if (isSkipped && name) out.add(name);
            if (cb) {
              const innerParams = new Map(params);
              const innerSkipFns = new Map(skipFns);
              for (const shadowed of cb.names) {
                innerParams.delete(shadowed);
                innerSkipFns.delete(shadowed);
              }
              if (cb.first && name) innerParams.set(cb.first, name);
              if (name) for (const fn of cb.skipAliases) innerSkipFns.set(fn, name);
              scan(cb.bodyStart, cb.bodyEnd, isSkipped, innerParams, innerSkipFns, depth + 1);
            }
            i = close;
            continue;
          }
        }
      }

      // Drop shadowed context/skip names inside nested non-test functions and arrows.
      if (!dotted && (params.size > 0 || skipFns.size > 0)) {
        const startsFn =
          (tok.type === 'id' && (tok.value === 'function' || tok.value === 'async' || (tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '=>'))) ||
          (tok.type === 'punct' && tok.value === '(');
        if (startsFn) {
          const cb = extractCallback(tokens, matching, i, end, true);
          if (cb && cb.names.some((n) => params.has(n) || skipFns.has(n))) {
            const innerParams = new Map(params);
            const innerSkipFns = new Map(skipFns);
            for (const shadowed of cb.names) {
              innerParams.delete(shadowed);
              innerSkipFns.delete(shadowed);
            }
            scan(cb.bodyStart, cb.bodyEnd, inheritedSkip, innerParams, innerSkipFns, depth + 1);
            i = Math.max(i, cb.next - 1);
          }
        }
      }
    }
  };
  scan(0, tokens.length, false, new Map(), new Map(), 0);
}

function stripPython(source) {
  let out = '';
  let quote = null;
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
      } else {
        out += ch === '\n' ? '\n' : ' ';
      }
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
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out.split('\n');
}

const PY_RAISE_SKIP = /\braise\s+(?:[\w.]+\.)?SkipTest\b/;

function collectPythonAliases(lines) {
  const ns = new Set();
  const fns = new Map();
  for (const line of lines) {
    const trimmed = line.trim();
    const imp = /^import\s+unittest(?:\.case)?\s+as\s+(\w+)\b/.exec(trimmed);
    if (imp) {
      ns.add(imp[1]);
      continue;
    }
    const from = /^from\s+unittest(?:\.case)?\s+import\s+(.+)$/.exec(trimmed);
    if (from) {
      for (const item of from[1].replace(/[()]/g, '').split(',')) {
        const m = /^\s*(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(item);
        if (m && PY_SKIP_NAMES.has(m[1])) fns.set(m[2] ?? m[1], m[1]);
      }
    }
  }
  return { ns, fns };
}

function stripBalancedParens(text) {
  let arg = text.trim();
  while (arg.startsWith('(') && arg.endsWith(')')) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < arg.length - 1; i += 1) {
      if (arg[i] === '(') depth += 1;
      else if (arg[i] === ')') depth -= 1;
      if (depth === 0) {
        wrapsAll = false;
        break;
      }
    }
    if (!wrapsAll) break;
    arg = arg.slice(1, -1).trim();
  }
  return arg;
}

function pythonDecoratorSkips(trimmed, nextLine, aliases) {
  const m = /^@\s*([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)(?:\s*\((.*))?$/.exec(trimmed);
  if (!m) return false;
  const [, target, rest = ''] = m;
  let kind = null;
  if (target.includes('.')) {
    const parts = target.split('.');
    const leaf = parts.at(-1);
    const isUnittest = parts[0] === 'unittest' && (parts.length === 2 || (parts.length === 3 && parts[1] === 'case'));
    const isAlias = aliases.ns.has(parts[0]) && parts.length === 2;
    if ((isUnittest || isAlias) && PY_SKIP_NAMES.has(leaf)) kind = leaf;
  } else if (PY_SKIP_NAMES.has(target)) {
    kind = target;
  } else if (aliases.fns.has(target)) {
    kind = aliases.fns.get(target);
  }
  if (!kind) return false;
  if (kind !== 'skipIf' && kind !== 'skipUnless') return true;

  const source = rest.trim() ? rest : nextLine;
  let depth = 0;
  let end = source.length;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) {
        end = i;
        break;
      }
      depth -= 1;
    } else if (ch === ',' && depth === 0) {
      end = i;
      break;
    }
  }
  const arg = stripBalancedParens(source.slice(0, end));
  if (kind === 'skipIf' && (arg === 'False' || arg === 'None' || arg === '0')) return false;
  if (kind === 'skipUnless' && arg === 'True') return false;
  return true;
}

function inlineDefBody(trimmed) {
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

function bodySkips(text, param) {
  if (PY_RAISE_SKIP.test(text)) return true;
  if (!param) return false;
  return new RegExp(`(?<![\\w.])${param}\\.skipTest\\s*\\(`).test(text);
}

function pythonSkipped(source, out) {
  const lines = stripPython(source);
  const aliases = collectPythonAliases(lines);
  let parenDepth = 0;
  let pending = null;
  let currentClass = null;
  let currentMethod = null;
  let inModuleSetup = false;
  let moduleSkipped = false;
  const allNames = [];

  const finishClass = () => {
    if (currentClass?.setUpSkipped) {
      out.add(tidy(currentClass.name));
      for (const method of currentClass.methods) out.add(method);
    }
    currentClass = null;
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const continuation = parenDepth > 0;
    for (const ch of line) {
      if (ch === '(' || ch === '[' || ch === '{') parenDepth += 1;
      else if ((ch === ')' || ch === ']' || ch === '}') && parenDepth > 0) parenDepth -= 1;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (continuation) {
      if (inModuleSetup && PY_RAISE_SKIP.test(trimmed)) moduleSkipped = true;
      else if (currentMethod && bodySkips(trimmed, currentMethod.param)) {
        if (currentMethod.isSetup) currentClass.setUpSkipped = true;
        else if (currentMethod.fullName) out.add(currentMethod.fullName);
      }
      continue;
    }

    const indent = /^[ \t]*/.exec(line)[0].replace(/\t/g, '        ').length;
    if (inModuleSetup && indent > 0) {
      if (PY_RAISE_SKIP.test(trimmed)) moduleSkipped = true;
      continue;
    }
    inModuleSetup = false;
    if (currentMethod && indent > currentMethod.indent) {
      if (bodySkips(trimmed, currentMethod.param)) {
        if (currentMethod.isSetup) currentClass.setUpSkipped = true;
        else if (currentMethod.fullName) out.add(currentMethod.fullName);
      }
      continue;
    }
    currentMethod = null;
    if (currentClass && indent <= currentClass.indent) finishClass();
    if (pending && pending.indent !== indent) pending = null;

    if (trimmed.startsWith('@')) {
      const nextLine = lines[idx + 1] ?? '';
      pending = { indent, skip: Boolean(pending?.skip) || pythonDecoratorSkips(trimmed, nextLine, aliases) };
      continue;
    }

    const cls = /^class\s+(\w+)\b/.exec(trimmed);
    if (cls) {
      const skipped = Boolean(pending?.skip);
      pending = null;
      if (!currentClass) {
        const name = tidy(cls[1]);
        allNames.push(name);
        currentClass = { name: cls[1], indent, skipped, setUpSkipped: false, methods: [] };
        if (skipped) out.add(name);
      }
      continue;
    }

    const fn = /^(?:async\s+)?def\s+(\w+)\s*\(\s*(\w+)?/.exec(trimmed);
    if (fn) {
      const skipped = Boolean(pending?.skip);
      pending = null;
      const [, name, param = 'self'] = fn;
      const inline = inlineDefBody(trimmed);
      if (currentClass) {
        if (name.startsWith('test')) {
          const fullName = tidy(`${currentClass.name}.${name}`);
          currentClass.methods.push(fullName);
          allNames.push(fullName);
          if (skipped || currentClass.skipped || (inline && bodySkips(inline, param))) out.add(fullName);
          currentMethod = { indent, param, fullName, isSetup: false };
        } else if (name === 'setUp' || name === 'setUpClass') {
          if (inline && bodySkips(inline, param)) currentClass.setUpSkipped = true;
          currentMethod = { indent, param, fullName: null, isSetup: true };
        } else {
          currentMethod = { indent, param, fullName: null, isSetup: false };
        }
      } else if (indent === 0 && name === 'setUpModule') {
        if (inline && PY_RAISE_SKIP.test(inline)) moduleSkipped = true;
        inModuleSetup = true;
      }
      continue;
    }

    pending = null;
  }
  finishClass();
  if (moduleSkipped) for (const name of allNames) out.add(name);
}

/** Names of tests and suites marked skipped or todo in the given test files. */
export function skippedTests(files, runner, { onError } = {}) {
  const out = new Set();
  if (!runner) return out;
  for (const { path: file, content } of files) {
    if (!isTestFile(file, runner) || typeof content !== 'string') continue;
    try {
      if (runner === 'python') pythonSkipped(content, out);
      else nodeSkipped(content, out);
    } catch (err) {
      onError?.(file, err);
    }
  }
  out.delete('');
  return out;
}

/** Names of tests that are skipped or todo in `after` and were not in `before`. */
export function newlySkippedTests(before, after, runner, options = {}) {
  if (!runner || after.length === 0) return [];
  const start = skippedTests(before, runner, options);
  const end = skippedTests(after, runner, options);
  return [...end].filter((name) => !start.has(name)).slice(0, MAX_NEWLY_SKIPPED);
}
