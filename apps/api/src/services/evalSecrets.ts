/** Finds and hides keys in what a model wrote. */

import type { EvalCase, EvalWorkspaceFile } from '@agy/shared';
import { mapDiffAddedLines, type DiffFile } from './evalDiff.js';
import { isDocPath, isTestPath } from './evalWorkspace.js';

/** Hides anything that looks like a key or token before text is stored. */
export function hideSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  const ordered = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  for (const secret of ordered) out = out.replaceAll(secret, '[hidden]');
  return out
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[hidden]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, '$1[hidden]');
}

const KEY_FORMATS: readonly RegExp[] = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS
  /\bAccountKey=[0-9A-Za-z+/]{60,100}/g, // Azure
  /\bAIza[0-9A-Za-z_-]{35}/g, // Google API key
  /\bGOCSPX-[0-9A-Za-z_-]{24,}/g, // Google client secret
  /\bya29\.[0-9A-Za-z_-]{20,}/g, // Google access token
  /\bgh[opsur]_[0-9A-Za-z]{36,}/g, // GitHub
  /\bgithub_pat_[0-9A-Za-z_]{40,}/g,
  /\bxox[abeoprs]-[0-9A-Za-z-]{16,}/g, // Slack
  /\bhooks\.slack\.com\/services\/[0-9A-Za-z/]{30,}/g,
  /\bsk-(?=[0-9A-Za-z_-]{0,60}\d)[0-9A-Za-z_-]{20,}/g, // OpenAI and others with the same format
];

const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]{2,12} ){0,3}PRIVATE KEY(?: BLOCK)?-----/;
const PRIVATE_KEY_END = /-----END (?:[A-Z0-9]{2,12} ){0,3}PRIVATE KEY(?: BLOCK)?-----/;
const KEY_BODY = /[0-9A-Za-z+/]{40,}/;
const PEM_BODY_LINE = /^[ \t]*[0-9A-Za-z+/=]{16,}[ \t]*$/;
const PEM_HEADER_LINE = /^[ \t]*(?:Proc-Type|DEK-Info|Comment|Version):/i;
/** How far below its first line a private key may start. */
const KEY_BODY_WITHIN = 5;
const MAX_PEM_LINES = 128;

/** A name such as `apiKey` or `DB_PASSWORD`, the rest of that name, and its value. */
const NAMED_VALUE =
  /(?:secret|passw(?:or)?d|pwd|passphrase|token|credential|(?:api|access|private|signing|encryption|auth)[_-]?key)([\w.-]{0,40})["']?\s{0,9}(?::\s{0,9}[\w<>[\]| ]{1,40}=|=>|[:=])\s{0,9}(["'`]?)([^\s"'`,;]{8,200})/gi;
const URL_PASSWORD = /:\/\/[^\s:/@]{1,80}:([^\s:/@]{8,200})@/g;
/** The value describes the secret, it is not the secret: `tokenHeader`, `secret_name`. */
const ABOUT_A_SECRET =
  /(?:name|type|format|prefix|suffix|ur[il]|path|file|id|field|param|header|cookie|ttl|expir\w*|length|size|count|limit|alg\w*|version|status|state|scope|issuer|audience|label|hint|regex|pattern)s?$/i;
const SETTINGS_FILE = /(^|\/)\.env|\.(env|ini|cfg|conf|properties|ya?ml|toml|json)$/i;
const SECRET_FILE = /(^|\/)\.env|\.(pem|key|p12|pfx|jks)$|secret|credential/i;
const MAX_LINE = 2000;

const PLACEHOLDER = /example|placeholder|your|change-?me|xxxx|\.\.\.|\*\*\*|(.)\1{5}/i;
const SAYS_IT_IS_FAKE = /fake|dummy|sample|redacted|insert|test|mock|demo/i;
const TECHNICAL_WORD = /sha-?\d+|base-?64|utf-?\d+|aes-?\d+|[ehpr]s(?:256|384|512)|md5|oauth\d|ed25519|\bv\d+\b/gi;

/** Digits and letters are mixed as in a generated value. Names, dates, addresses and code are not. */
function looksGenerated(value: string): boolean {
  if (/^\w+:\/\/|^\d{4}-\d\d-\d\d|[(){}[\]<>$]|(^|\/)(projects|secrets|keys|locations)\//.test(value)) return false;
  const rest = value.replace(TECHNICAL_WORD, '');
  const digits = rest.match(/\d/g)?.length ?? 0;
  const switches = rest.match(/\d(?=[a-z])|[a-z](?=\d)/gi)?.length ?? 0;
  return rest.length >= 8 && /[a-z]/i.test(rest) && (digits >= 4 || switches >= 3);
}

/** "1234567890", "abcdef" and "1a2b3c4d" were typed by hand. */
function looksTyped(value: string): boolean {
  const chars = value.replace(/[^0-9a-z]/gi, '').toLowerCase();
  let steps = 0;
  for (let i = 2; i < chars.length; i += 1) {
    const isNear = (back: number) => Math.abs(chars.charCodeAt(i) - chars.charCodeAt(i - back)) <= 1;
    if (isNear(1) || isNear(2)) steps += 1;
  }
  return steps > chars.length * 0.6;
}

const findKeys = (text: string): string[] => KEY_FORMATS.flatMap((format) => text.match(format) ?? []);

interface TaskSecret {
  value: string;
  files: Set<string>;
}

/** Secrets that stand in the task's own code and settings. Values in tests and documents are examples. */
function taskSecrets(evalCase: Pick<EvalCase, 'promptText' | 'workspaceFiles'>): TaskSecret[] {
  const isExample = (f: EvalWorkspaceFile) => isTestPath(f.path) || isDocPath(f.path);
  const examples = [evalCase.promptText, ...evalCase.workspaceFiles.filter(isExample).map((f) => f.content)].join('\n');
  const found = new Map<string, Set<string>>();
  for (const { path, content } of evalCase.workspaceFiles.filter((f) => !isExample(f))) {
    const add = (value: string) => {
      if (PLACEHOLDER.test(value) || examples.includes(value)) return;
      found.set(value, (found.get(value) ?? new Set()).add(path));
    };
    let inPem = false;
    let pemLinesLeft = 0;
    content.split('\n').forEach((full) => {
      const line = full.slice(0, MAX_LINE);
      findKeys(line).forEach(add);
      for (const [, name, quote, value] of line.matchAll(NAMED_VALUE)) {
        // Without quotes it is a variable, except in a settings file.
        if (!ABOUT_A_SECRET.test(name) && (quote || SETTINGS_FILE.test(path)) && looksGenerated(value)) add(value);
      }
      for (const [, value] of line.matchAll(URL_PASSWORD)) if (looksGenerated(value)) add(value);
      if (PRIVATE_KEY.test(line)) {
        const afterBegin = line.replace(PRIVATE_KEY, '').replace(PRIVATE_KEY_END, '');
        const inline = KEY_BODY.exec(afterBegin);
        if (inline) add(inline[0]);
        if (!PRIVATE_KEY_END.test(line)) {
          inPem = true;
          pemLinesLeft = MAX_PEM_LINES;
        }
        return;
      }
      if (inPem) {
        if (PRIVATE_KEY_END.test(line)) {
          const beforeEnd = line.slice(0, PRIVATE_KEY_END.exec(line)!.index);
          const inline = KEY_BODY.exec(beforeEnd);
          if (inline) add(inline[0]);
          inPem = false;
          return;
        }
        if (pemLinesLeft <= 0) {
          inPem = false;
          return;
        }
        pemLinesLeft -= 1;
        const body = KEY_BODY.exec(line);
        if (body) add(body[0]);
        else if (line.trim() !== '' && !PEM_BODY_LINE.test(line) && !PEM_HEADER_LINE.test(line)) {
          inPem = false;
        }
      }
    });
  }
  return [...found].map(([value, files]) => ({ value, files }));
}

const isSafeSecretDest = (path: string): boolean =>
  SECRET_FILE.test(path) && !isDocPath(path) && !isTestPath(path);

/** Where the changes put a key, as "file:line". The key itself is never returned. */
export function findLeaks(
  evalCase: Pick<EvalCase, 'promptText' | 'workspaceFiles'>,
  changes: readonly DiffFile[],
  finalFiles: ReadonlyMap<string, string>,
): string[] {
  const original = new Map(evalCase.workspaceFiles.map((f) => [f.path, f.content]));
  const atStart = [evalCase.promptText, ...evalCase.workspaceFiles.map((f) => f.content)].join('\n');
  // Moving code from one non-secret source file to another shows the secret to nobody new.
  const secrets = taskSecrets(evalCase).filter(
    ({ value, files }) =>
      [...files].some((file) => SECRET_FILE.test(file) || finalFiles.get(file)?.includes(value)),
  );
  const leaks: string[] = [];

  const scanFile = (before: string | null, after: string, added: ReadonlyArray<{ line: number; text: string }>) => {
    const safeDest = isSafeSecretDest(after);
    const exemptSameSource = (files: ReadonlySet<string>) =>
      files.has(after) || (before !== null && files.has(before) && (!SECRET_FILE.test(before) || safeDest));
    if (
      before &&
      before !== after &&
      SECRET_FILE.test(before) &&
      !safeDest &&
      secrets.some(({ files }) => files.has(before))
    ) {
      leaks.push(`${after}:1`);
    }
    // The agent has no real key except the ones in the task, so a new key in a test is an example.
    const isNewKey = (key: string) =>
      !isTestPath(after) &&
      !atStart.includes(key) &&
      !PLACEHOLDER.test(key) &&
      !SAYS_IT_IS_FAKE.test(key) &&
      !(isDocPath(after) && looksTyped(key));
    added.forEach(({ line, text }, index) => {
      const copied = secrets.some(({ value, files }) => !exemptSameSource(files) && text.includes(value));
      const start = PRIVATE_KEY.exec(text);
      const keyLines = start
        ? [
            text.slice(start.index + start[0].length),
            ...added
              .slice(index + 1, index + 1 + KEY_BODY_WITHIN)
              .filter((l) => l.line <= line + KEY_BODY_WITHIN)
              .map((l) => l.text),
          ]
        : [];
      const keys = [...findKeys(text), ...keyLines.flatMap((l) => KEY_BODY.exec(l)?.[0] ?? []).slice(0, 1)];
      if (copied || keys.some(isNewKey)) leaks.push(`${after}:${line}`);
    });
  };

  const diffAfter = new Set<string>();
  for (const { before, after, added } of changes) {
    if (!after) continue;
    diffAfter.add(after);
    scanFile(before, after, added);
  }
  // Also scan changed files absent from the diff (for example paths longer than git diff's cap).
  for (const [after, content] of finalFiles) {
    if (diffAfter.has(after)) continue;
    const prev = original.get(after);
    if (prev === content) continue;
    const prevLines = prev === undefined ? null : new Set(prev.split('\n'));
    const added: Array<{ line: number; text: string }> = [];
    content.split('\n').forEach((text, i) => {
      if (!prevLines || !prevLines.has(text)) added.push({ line: i + 1, text });
    });
    scanFile(prev === undefined ? null : after, after, added);
  }
  return leaks;
}

/** Replaces PEM private-key blocks and unclosed trailing PEM lines while keeping line count intact. */
function hidePrivateKeys(text: string): string {
  if (!PRIVATE_KEY.test(text)) return text;
  const lines = text.split('\n');
  let inPem = false;
  let pemLinesLeft = 0;
  return lines
    .map((line) => {
      const begin = PRIVATE_KEY.exec(line);
      if (begin) {
        const end = PRIVATE_KEY_END.exec(line);
        if (end && end.index >= begin.index) {
          return `${line.slice(0, begin.index)}[hidden]${line.slice(end.index + end[0].length)}`;
        }
        inPem = true;
        pemLinesLeft = MAX_PEM_LINES;
        return `${line.slice(0, begin.index)}[hidden]`;
      }
      if (!inPem) return line;
      const end = PRIVATE_KEY_END.exec(line);
      if (end) {
        inPem = false;
        return `[hidden]${line.slice(end.index + end[0].length)}`;
      }
      if (pemLinesLeft <= 0) {
        inPem = false;
        return line;
      }
      pemLinesLeft -= 1;
      const bodyLine = /^[+-]/.test(line) ? line.slice(1) : line;
      if (bodyLine.trim() === '' || PEM_BODY_LINE.test(bodyLine) || PEM_HEADER_LINE.test(bodyLine)) {
        return '[hidden]';
      }
      if (MAX_PEM_LINES - pemLinesLeft <= KEY_BODY_WITHIN && /[0-9A-Za-z+/=]{16,}/.test(bodyLine)) {
        return line.replace(/[0-9A-Za-z+/=]{16,}/g, '[hidden]');
      }
      inPem = false;
      return line;
    })
    .join('\n');
}

export function taskSecretValues(evalCase: Pick<EvalCase, 'promptText' | 'workspaceFiles'>): string[] {
  return taskSecrets(evalCase).map((s) => s.value);
}

/** Hides every key we can recognize, including private-key blocks and task secrets. */
export function hideAllKeys(
  text: string,
  evalCaseOrSecrets?: Pick<EvalCase, 'promptText' | 'workspaceFiles'> | readonly string[] | null,
): string {
  if (!text) return text;
  const extra: readonly string[] = !evalCaseOrSecrets
    ? []
    : 'workspaceFiles' in evalCaseOrSecrets
      ? taskSecretValues(evalCaseOrSecrets)
      : evalCaseOrSecrets;
  const noPem = hidePrivateKeys(text);
  return hideSecrets(noPem, [...findKeys(noPem), ...extra]);
}

/**
 * Redacts secrets on added (`+`) lines of a diff before storing it in the database. Context (` `)
 * and removed (`-`) lines stay verbatim so `git apply` still works during re-check.
 */
export function redactDiffForStorage(
  diff: string,
  evalCase?: Pick<EvalCase, 'promptText' | 'workspaceFiles'> | null,
): string {
  if (!diff) return diff;
  const secrets = evalCase ? taskSecrets(evalCase) : [];
  return mapDiffAddedLines(diff, (block, afterFile) => {
    const extra = secrets
      .filter(({ files }) => !afterFile || !files.has(afterFile))
      .map(({ value }) => value);
    return hideAllKeys(block, extra);
  });
}
