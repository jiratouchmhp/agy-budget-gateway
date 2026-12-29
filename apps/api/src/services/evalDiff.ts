/** Reads the code changes of an attempt: `git diff` output with the prefixes `a/` and `b/`. */

import type { EvalCase, EvalRunnerResultInput } from '@agy/shared';

export interface DiffFile {
  /** Null when the file is new. */
  before: string | null;
  /** Null when the file was deleted. */
  after: string | null;
  binary: boolean;
  added: Array<{ line: number; text: string }>;
}

const ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
};

/** Git quotes names with unusual characters and writes their bytes as octal numbers. */
function unquote(name: string): string {
  if (name.length < 2 || !name.startsWith('"') || !name.endsWith('"')) return name;
  const parts = [...name.slice(1, -1).matchAll(/\\([0-7]{3}|[^0-7])|[^\\]+/g)].map(([all, code]) => {
    if (code === undefined) return Buffer.from(all);
    return code.length === 3 ? Buffer.from([parseInt(code, 8)]) : Buffer.from(ESCAPES[code] ?? code);
  });
  return Buffer.concat(parts).toString('utf8');
}

/** `b/src/x.ts` -> `src/x.ts`, `/dev/null` -> null. Git ends a name that has spaces with a tab. */
function fileName(raw: string): string | null {
  const name = unquote(raw.replace(/\t$/, ''));
  return name === '/dev/null' ? null : name.replace(/^[ab]\//, '');
}

export function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let named = false;
  let oldLeft = 0;
  let newLeft = 0;
  let line = 0;
  const start = (before: string | null, after: string | null) => {
    file = { before, after, binary: false, added: [] };
    files.push(file);
    named = false;
  };

  for (const text of diff.split('\n')) {
    if (text.startsWith('diff --git ')) {
      // Both names are the same here, or the lines below say what they are.
      const names = text.slice(11);
      const middle = (names.length - 1) / 2;
      if (names[middle] === ' ') start(fileName(names.slice(0, middle)), fileName(names.slice(middle + 1)));
      else start(null, null);
      oldLeft = 0;
      newLeft = 0;
    } else if (file && (oldLeft > 0 || newLeft > 0)) {
      // Count the lines, because a changed line can look like a header.
      if (text.startsWith('+')) {
        file.added.push({ line, text: text.slice(1) });
        line += 1;
        newLeft -= 1;
      } else if (text.startsWith('-')) {
        oldLeft -= 1;
      } else if (!text.startsWith('\\')) {
        line += 1;
        oldLeft -= 1;
        newLeft -= 1;
      }
    } else if (text.startsWith('--- ')) {
      if (!file || named) start(null, null);
      file!.before = fileName(text.slice(4));
      named = true;
    } else if (!file) {
      continue;
    } else if (text.startsWith('+++ ')) {
      file.after = fileName(text.slice(4));
    } else if (text.startsWith('rename from ')) {
      file.before = fileName(text.slice(12));
    } else if (text.startsWith('rename to ')) {
      file.after = fileName(text.slice(10));
    } else if (text.startsWith('new file mode ')) {
      file.before = null;
    } else if (text.startsWith('deleted file mode ')) {
      file.after = null;
    } else if (text.startsWith('Binary files ') || text === 'GIT binary patch') {
      file.binary = true;
      const bin = /^Binary files (.+) and (.+) differ$/.exec(text);
      if (bin) {
        file.before ??= fileName(bin[1]);
        file.after ??= fileName(bin[2]);
      }
    } else {
      const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
      if (hunk) {
        oldLeft = Number(hunk[1] ?? 1);
        line = Number(hunk[2]);
        newLeft = Number(hunk[3] ?? 1);
      }
    }
  }
  return files;
}

/** Matches the maximum diff length accepted by `EvalRunnerResultInputSchema`. */
export const DIFF_STORAGE_LIMIT = 500_000;
export const SHORTENED_SUFFIX = '\n...[shortened]';

/** The runner shortens a long diff and says so in the last line. No line of a diff starts like that. */
const CUT_OFF = /\n\.\.\.\[shortened\]$/;

export const isCutOff = (diff: string): boolean =>
  CUT_OFF.test(diff) || diff.length >= DIFF_STORAGE_LIMIT;

/** Marks a diff that filled the whole field, so nobody takes it for a complete one even after redaction. */
export const markCutOff = (diff: string, limit = DIFF_STORAGE_LIMIT): string =>
  diff.length < limit || CUT_OFF.test(diff) ? diff : `${diff}${SHORTENED_SUFFIX}`;

/**
 * Rewrites only added (`+`) lines inside diff hunks while leaving headers, context (` `), and
 * removed (`-`) lines verbatim so `git apply` still matches the original starting files on re-check.
 */
export function mapDiffAddedLines(
  diff: string,
  transform: (addedBlock: string, afterFile: string | null) => string,
): string {
  if (!diff) return diff;
  const lines = diff.split('\n');
  const out: string[] = [];
  let inFile = false;
  let named = false;
  let afterFile: string | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  let pending: string[] = [];

  const flush = () => {
    if (pending.length === 0) return;
    const replaced = transform(pending.join('\n'), afterFile).split('\n');
    for (let i = 0; i < pending.length; i += 1) {
      out.push(`+${replaced[i] ?? '[hidden]'}`);
    }
    pending = [];
  };

  for (const text of lines) {
    if (text.startsWith('diff --git ')) {
      flush();
      inFile = true;
      named = false;
      const names = text.slice(11);
      const middle = (names.length - 1) / 2;
      afterFile = names[middle] === ' ' ? fileName(names.slice(middle + 1)) : null;
      oldLeft = 0;
      newLeft = 0;
      out.push(text);
    } else if (inFile && (oldLeft > 0 || newLeft > 0)) {
      if (text.startsWith('+')) {
        pending.push(text.slice(1));
        newLeft -= 1;
      } else if (text.startsWith('-')) {
        flush();
        oldLeft -= 1;
        out.push(text);
      } else if (text.startsWith('\\')) {
        flush();
        out.push(text);
      } else {
        flush();
        oldLeft -= 1;
        newLeft -= 1;
        out.push(text);
      }
    } else {
      flush();
      if (text.startsWith('--- ')) {
        if (!inFile || named) afterFile = null;
        inFile = true;
        named = true;
      } else if (inFile) {
        if (text.startsWith('+++ ')) afterFile = fileName(text.slice(4));
        else if (text.startsWith('rename to ')) afterFile = fileName(text.slice(10));
        else if (text.startsWith('deleted file mode ')) afterFile = null;
        else {
          const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
          if (hunk) {
            oldLeft = Number(hunk[1] ?? 1);
            newLeft = Number(hunk[3] ?? 1);
          }
        }
      }
      out.push(text);
    }
  }
  flush();
  return out.join('\n');
}

/** Empty string means "changed nothing" and is valid; null or a cut-off diff cannot be re-checked. */
export const hasUsableSavedDiff = (diff: string | null | undefined): diff is string =>
  typeof diff === 'string' && !isCutOff(diff);

type SentChanges = Pick<EvalRunnerResultInput, 'diff' | 'files' | 'errorDetail'>;

const sentPath = (path: string): string => path.replace(/^\.\//, '');

/** The runner sends a result without the changes when it was too large to be accepted. */
export const lostChanges = (result: Pick<SentChanges, 'errorDetail'>): boolean =>
  /changed files could not be stored/i.test(result.errorDetail ?? '');

/** False when some changed text file is not in the result, because the result got too large. */
export function hasAllFiles(result: SentChanges, changes: readonly DiffFile[]): boolean {
  if (lostChanges(result) || isCutOff(result.diff)) return false;
  const sent = new Set(result.files.map((f) => sentPath(f.path)));
  return changes.every(({ after, binary }) => after === null || binary || sent.has(after));
}

/** The task's files with the agent's changes on top, minus the files it deleted or renamed. */
export function finalFiles(
  evalCase: Pick<EvalCase, 'workspaceFiles'>,
  result: Pick<SentChanges, 'files'>,
  changes: readonly DiffFile[],
): Map<string, string> {
  const files = new Map(evalCase.workspaceFiles.map((f) => [f.path, f.content]));
  const sent = new Map(result.files.map((f) => [sentPath(f.path), f.content]));
  for (const { before, after } of changes) {
    if (before && before !== after && (after === null || sent.has(after))) files.delete(before);
  }
  for (const [path, content] of sent) files.set(path, content);
  return files;
}
