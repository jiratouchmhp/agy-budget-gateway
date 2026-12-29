import { type Drafts, isRequiredIn, type Op, type Schema, type Setting } from './layers.ts';
import { parseTemplate, type Part } from './references.ts';
import type { Entry, Problem, Value } from './settings.ts';

interface Result {
  value?: Value;
  hidden: boolean;
  /** The setting has a problem, or failed only because of another setting that does. */
  failed?: boolean;
}

type Requirement = 'required' | 'optional' | 'blocked' | 'bad-ref' | 'pending';

type EvalOutcome =
  | { kind: 'ok'; value: unknown; hidden: boolean }
  | { kind: 'pending' }
  | { kind: 'bad-ref' }
  | { kind: 'wrong-type' }
  | { kind: 'blocked' };

const FITS: Record<Setting['type'], (value: unknown) => boolean> = {
  text: (value) => typeof value === 'string',
  integer: (value) => typeof value === 'number' && Number.isSafeInteger(value),
  boolean: (value) => typeof value === 'boolean',
  list: (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string'),
};

function valuesEqual(a: Value, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
  }
  return a === b;
}

/** Drops everything superseded by a later replace or clear, and optionally drops all file entries. */
function effectiveOps(ops: Op[], dropFiles: boolean): { base?: Op; edits: Op[] } {
  let base: Op | undefined;
  const edits: Op[] = [];
  for (const op of ops) {
    if (dropFiles && op.from === 'file') continue;
    if (op.kind === 'replace') {
      base = op;
      edits.length = 0;
    } else if (op.kind === 'clear') {
      base = undefined;
      edits.length = 0;
    } else {
      edits.push(op);
    }
  }
  return { base, edits };
}

/** Finds every setting in `nodes` that lies on a directed cycle of `waitFor` edges. */
function cycleMembers(nodes: Iterable<string>, waitFor: Map<string, Set<string>>): string[] {
  const members: string[] = [];
  for (const start of nodes) {
    const reached = new Set(waitFor.get(start));
    for (const next of reached) {
      for (const other of waitFor.get(next) ?? []) reached.add(other);
    }
    if (reached.has(start)) members.push(start);
  }
  return members;
}

/**
 * Resolves references and checks every setting via a wait-for fixpoint. Because fallbacks, dynamic
 * reference names, and `requiredWhen` are evaluated lazily, only edges that are actually needed
 * are added to `waitFor` and can form a `circle`.
 */
export function resolve(schema: Schema, environment: string, drafts: Drafts) {
  const hasSetting = (name: string) => Object.hasOwn(schema.settings, name);
  const names = Object.keys(schema.settings);
  const condsOf = (name: string): [string, Value][] => {
    const setting = schema.settings[name];
    if (!setting || isRequiredIn(setting, environment) || !setting.requiredWhen) return [];
    return Object.entries(setting.requiredWhen);
  };

  const dropFiles = new Set<string>();
  const secretDecided = new Map<string, 'required' | 'optional'>();
  for (const name of names) {
    const setting = schema.settings[name];
    if (setting.secret && isRequiredIn(setting, environment)) {
      // Bug: checks wrong-type file entries on a requiredIn secret instead of dropping them first.
      const hasWrongType = (drafts.get(name) ?? []).some(
        (op) => op.from === 'file' && op.kind === 'replace' && typeof op.value !== 'string' && !FITS[setting.type](op.value),
      );
      if (!hasWrongType) dropFiles.add(name);
      secretDecided.set(name, 'required');
    }
  }

  const problems: Problem[] = [];
  const results = new Map<string, Result>();

  function checkRequired(name: string, waits: Set<string>): Requirement {
    const setting = schema.settings[name];
    if (isRequiredIn(setting, environment)) return 'required';
    const conds = condsOf(name);
    if (conds.length === 0) return 'optional';
    let hasUnknown = false;
    let sawMismatch = false;
    let sawPending = false;
    let sawFailed = false;
    for (const [target, expected] of conds) {
      if (!hasSetting(target)) {
        hasUnknown = true;
        continue;
      }
      const res = results.get(target);
      if (!res) {
        waits.add(target);
        sawPending = true;
      } else if (res.failed) {
        sawFailed = true;
      } else if (res.value === undefined || !valuesEqual(res.value, expected)) {
        sawMismatch = true;
      }
    }
    if (sawMismatch && !hasUnknown) return 'optional';
    if (sawPending) return 'pending';
    if (hasUnknown) return 'bad-ref';
    if (sawFailed) return 'blocked';
    return 'required';
  }

  function evalParts(parts: Part[], isWhole: boolean, waits: Set<string>): EvalOutcome {
    if (isWhole && parts.length === 1 && parts[0].kind === 'ref') {
      const ref = parts[0];
      const nameRes = evalParts(ref.name, false, waits);
      if (nameRes.kind !== 'ok') return nameRes;
      const targetName = nameRes.value as string;
      if (!hasSetting(targetName)) return { kind: 'bad-ref' };
      const source = results.get(targetName);
      if (!source) {
        waits.add(targetName);
        return { kind: 'pending' };
      }
      if (source.failed) return { kind: 'blocked' };
      if (source.value === undefined) {
        if (ref.fallback === undefined) return { kind: 'bad-ref' };
        const fb = evalParts(ref.fallback, true, waits);
        if (fb.kind !== 'ok') return fb;
        return { kind: 'ok', value: fb.value, hidden: nameRes.hidden || fb.hidden };
      }
      const val = Array.isArray(source.value) ? [...source.value] : source.value;
      return { kind: 'ok', value: val, hidden: nameRes.hidden || source.hidden };
    }

    let out = '';
    let hidden = false;
    let sawPending = false;
    let sawBadRef = false;
    let sawBlocked = false;
    for (const part of parts) {
      if (part.kind === 'text') {
        out += part.text;
        continue;
      }
      const nameRes = evalParts(part.name, false, waits);
      if (nameRes.kind === 'pending') {
        sawPending = true;
        continue;
      }
      if (nameRes.kind === 'bad-ref') {
        sawBadRef = true;
        continue;
      }
      if (nameRes.kind === 'blocked') {
        sawBlocked = true;
        continue;
      }
      if (nameRes.kind !== 'ok') continue;
      const targetName = nameRes.value as string;
      if (!hasSetting(targetName)) {
        sawBadRef = true;
        continue;
      }
      const source = results.get(targetName);
      if (!source) {
        waits.add(targetName);
        sawPending = true;
        continue;
      }
      if (source.failed) {
        sawBlocked = true;
        continue;
      }
      if (source.value === undefined) {
        if (part.fallback === undefined) {
          sawBadRef = true;
        } else {
          const fb = evalParts(part.fallback, false, waits);
          if (fb.kind === 'pending') sawPending = true;
          else if (fb.kind === 'bad-ref') sawBadRef = true;
          else if (fb.kind === 'blocked') sawBlocked = true;
          else if (fb.kind === 'ok') {
            out += String(fb.value);
            if (nameRes.hidden || fb.hidden) hidden = true;
          }
        }
        continue;
      }
      if (Array.isArray(source.value)) {
        sawBadRef = true;
        continue;
      }
      out += String(source.value);
      if (nameRes.hidden || source.hidden) hidden = true;
    }
    if (sawPending) return { kind: 'pending' };
    if (sawBadRef) return { kind: 'bad-ref' };
    if (sawBlocked) return { kind: 'blocked' };
    return { kind: 'ok', value: out, hidden };
  }

  function evalValue(raw: unknown, isWhole: boolean, waits: Set<string>): EvalOutcome {
    if (typeof raw === 'string') return evalParts(parseTemplate(raw), isWhole, waits);
    if (Array.isArray(raw)) {
      const items: string[] = [];
      let hidden = false;
      let sawPending = false;
      let sawBadRef = false;
      let sawWrongType = false;
      let sawBlocked = false;
      for (const entry of raw) {
        if (typeof entry !== 'string') {
          sawWrongType = true;
          continue;
        }
        const res = evalParts(parseTemplate(entry), false, waits);
        if (res.kind === 'pending') sawPending = true;
        else if (res.kind === 'bad-ref') sawBadRef = true;
        else if (res.kind === 'blocked') sawBlocked = true;
        else if (res.kind === 'ok') {
          items.push(res.value as string);
          if (res.hidden) hidden = true;
        }
      }
      if (sawPending) return { kind: 'pending' };
      if (sawBadRef) return { kind: 'bad-ref' };
      if (sawBlocked) return { kind: 'blocked' };
      if (sawWrongType) return { kind: 'wrong-type' };
      return { kind: 'ok', value: items, hidden };
    }
    return { kind: 'ok', value: typeof raw === 'number' && raw === 0 ? 0 : raw, hidden: false };
  }

  function step(name: string, waits: Set<string>, markProgress: () => void): Result | undefined {
    const setting = schema.settings[name];
    const fail = (problem: Problem['problem']): Result => {
      problems.push({ setting: name, problem });
      return { hidden: true, failed: true };
    };

    const rawOps = drafts.get(name) ?? [];
    if (setting.secret && !secretDecided.has(name) && condsOf(name).length > 0) {
      const withFiles = effectiveOps(rawOps, false);
      const usesFile = withFiles.base?.from === 'file' || withFiles.edits.some((op) => op.from === 'file');
      if (usesFile) {
        const req = checkRequired(name, waits);
        if (req === 'pending') return undefined;
        if (req === 'bad-ref') return fail('bad reference');
        if (req === 'blocked') return { hidden: true, failed: true };
        secretDecided.set(name, req);
        if (req === 'required') dropFiles.add(name);
        markProgress();
      }
    }

    const { base, edits } = effectiveOps(rawOps, dropFiles.has(name));
    let sawPending = false;
    let sawBadRef = false;
    let sawWrongType = false;
    let sawBlocked = false;
    let hidden = setting.secret === true;

    const noteFailure = (res: EvalOutcome) => {
      if (res.kind === 'pending') sawPending = true;
      else if (res.kind === 'bad-ref') sawBadRef = true;
      else if (res.kind === 'wrong-type') sawWrongType = true;
      else if (res.kind === 'blocked') sawBlocked = true;
    };

    const baseRes = base ? evalValue(base.value, true, waits) : undefined;
    if (baseRes && baseRes.kind !== 'ok') noteFailure(baseRes);
    else if (baseRes?.hidden) hidden = true;

    const editResults: { kind: 'add' | 'remove'; items: string[] }[] = [];
    for (const edit of edits) {
      const res = evalValue(edit.value, false, waits);
      if (res.kind !== 'ok') {
        noteFailure(res);
      } else {
        if (res.hidden) hidden = true;
        if (!FITS.list(res.value)) sawWrongType = true;
        else editResults.push({ kind: edit.kind as 'add' | 'remove', items: res.value as string[] });
      }
    }

    if (sawPending) return undefined;
    if (sawBadRef) return fail('bad reference');
    if (sawBlocked) return { hidden: true, failed: true };
    if (sawWrongType) return fail('wrong type');

    const resolveUnset = (): Result | undefined => {
      const decided = secretDecided.get(name);
      const req = decided ?? checkRequired(name, waits);
      if (req === 'pending') return undefined;
      if (req === 'bad-ref') return fail('bad reference');
      if (req === 'blocked') return { hidden: true, failed: true };
      if (req === 'required') return fail('missing');
      return { hidden: false };
    };

    if (edits.length === 0) {
      if (!baseRes || baseRes.kind !== 'ok') return resolveUnset();
      const value = baseRes.value;
      if (!FITS[setting.type](value)) return fail('wrong type');
      return { value: Array.isArray(value) ? [...value] : (value as Value), hidden };
    }

    let current: string[] | undefined;
    if (baseRes && baseRes.kind === 'ok') {
      if (!FITS.list(baseRes.value)) return fail('wrong type');
      current = [...(baseRes.value as string[])];
    }
    for (const edit of editResults) {
      if (edit.kind === 'add') {
        current = [...(current ?? []), ...edit.items];
      } else if (current !== undefined) {
        const drop = new Set(edit.items);
        current = current.filter((entry) => !drop.has(entry));
      }
    }
    if (current === undefined) return resolveUnset();
    if (!FITS[setting.type](current)) return fail('wrong type');
    return { value: current, hidden };
  }

  const remaining = new Set<string>(names);
  while (remaining.size > 0) {
    let progressed = true;
    let waitFor = new Map<string, Set<string>>();
    while (progressed && remaining.size > 0) {
      progressed = false;
      waitFor = new Map();
      for (const name of [...remaining]) {
        const waits = new Set<string>();
        const res = step(name, waits, () => {
          progressed = true;
        });
        if (res) {
          results.set(name, res);
          remaining.delete(name);
          progressed = true;
        } else {
          waitFor.set(name, waits);
        }
      }
    }
    if (remaining.size === 0) break;
    for (const name of cycleMembers(remaining, waitFor)) {
      problems.push({ setting: name, problem: 'circle' });
      results.set(name, { hidden: true, failed: true });
      remaining.delete(name);
    }
  }

  const entries: Entry[] = names.map((name) => {
    const { value, hidden } = results.get(name)!;
    return { name, value, hidden };
  });
  return { entries, problems };
}
