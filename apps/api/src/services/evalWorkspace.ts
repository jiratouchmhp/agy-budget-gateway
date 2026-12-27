/**
 * Pure in-memory virtual coding workspace and tool harness used during
 * multi-turn coding agent evaluation trials.
 *
 * All file reads, searches, edits, writes, and unified diffs stay strictly in
 * memory with zero host filesystem I/O.
 */

import type { EvalWorkspaceFile } from '@agy/shared';

export const MAX_VIRTUAL_PATH_LENGTH = 240;
export const MAX_WORKSPACE_FILES = 64;
export const MAX_WORKSPACE_FILE_CHARS = 250_000;
const MAX_TOOL_OUTPUT_CHARS = 24_000;
const MAX_SEARCH_MATCHES = 60;
const MAX_LCS_LINES = 1_500;

export interface EvalToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/**
 * OpenAI-compatible function-calling tool definitions exposed to candidate
 * models during `agent_workspace` evaluation trials.
 */
export const EVAL_CODING_TOOLS: readonly EvalToolSchema[] = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description:
        'List files in the virtual coding workspace. Optionally filter by a relative directory prefix.',
      parameters: {
        type: 'object',
        properties: {
          dir: {
            type: 'string',
            description:
              'Optional relative directory path (e.g. "src"). Omit or pass "." for workspace root.',
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        'Read the contents of a file in the workspace with 1-indexed line numbers. Optionally specify a line range.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative path of the file to read (e.g. "src/pagination.ts").',
          },
          start_line: {
            type: 'integer',
            minimum: 1,
            description: 'Optional 1-indexed start line (inclusive).',
          },
          end_line: {
            type: 'integer',
            minimum: 1,
            description: 'Optional 1-indexed end line (inclusive).',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_code',
      description:
        'Search across workspace files for a substring or regular expression pattern.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Search pattern (case-insensitive regex or literal text).',
          },
          glob: {
            type: 'string',
            description: 'Optional relative path glob filter (e.g. "src/**/*.ts" or "*.ts").',
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description:
        'Replace an exact, unique verbatim snippet inside an existing workspace file.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative path of an existing workspace file.',
          },
          target: {
            type: 'string',
            description:
              'Exact existing text to replace (including whitespace/indentation). Must occur exactly once.',
          },
          replacement: {
            type: 'string',
            description: 'Replacement text to insert in place of target.',
          },
        },
        required: ['path', 'target', 'replacement'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create a new file or completely overwrite an existing file in the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative path of the file to write.',
          },
          content: {
            type: 'string',
            description: 'Complete UTF-8 file contents.',
          },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_tests',
      description:
        'Compile TypeScript workspace files and run the task deterministic verification & unit test suite.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
  },
];

export interface VirtualToolExecutionResult {
  ok: boolean;
  output: string;
  hallucinatedPath?: string;
}

export interface VirtualWorkspaceChange {
  path: string;
  status: 'added' | 'modified' | 'deleted';
}

export interface VirtualWorkspaceToolStats {
  toolCallsCount: number;
  toolErrorsCount: number;
  hallucinatedPathCount: number;
}

export type RunVerifierCallback = () =>
  | Promise<string | VirtualToolExecutionResult>
  | string
  | VirtualToolExecutionResult;

/**
 * Sanitizes and normalizes a workspace-relative POSIX path.
 * Rejects path traversal (`..`), absolute paths (`/`, `\`, drive prefixes),
 * null bytes or ASCII control characters, and paths exceeding 240 chars.
 */
export function normalizeVirtualPath(
  rawPath: string,
  opts: { allowRoot?: boolean } = {},
): string {
  if (typeof rawPath !== 'string') {
    throw new Error('Invalid path: expected a string.');
  }
  if (rawPath.includes('\0') || /[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new Error('Invalid path: control characters and null bytes are not allowed.');
  }

  const trimmed = rawPath.trim();
  if (trimmed.length > MAX_VIRTUAL_PATH_LENGTH) {
    throw new Error(
      `Invalid path: path length (${trimmed.length}) exceeds maximum of ${MAX_VIRTUAL_PATH_LENGTH} characters.`,
    );
  }

  if (trimmed === '' || trimmed === '.' || trimmed === './') {
    if (opts.allowRoot) return '';
    throw new Error('Invalid path: path must not be empty or root directory.');
  }

  // Reject absolute paths (POSIX, UNC, Windows drive letter, or home tilde)
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.startsWith('~/') ||
    trimmed === '~'
  ) {
    throw new Error(`Invalid path '${trimmed}': absolute paths are not allowed.`);
  }

  const unified = trimmed.replace(/\\/g, '/');

  // Reject trailing slash on file paths
  if (!opts.allowRoot && unified.endsWith('/')) {
    throw new Error(`Invalid path '${trimmed}': file path must not end with '/'.`);
  }

  const rawSegments = unified.split('/');
  const cleanSegments: string[] = [];

  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') {
      continue;
    }
    if (seg === '..') {
      throw new Error(`Invalid path '${trimmed}': parent directory traversal ('..') is not allowed.`);
    }
    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0) {
    if (opts.allowRoot) return '';
    throw new Error(`Invalid path '${trimmed}': path resolves to empty location.`);
  }

  const normalized = cleanSegments.join('/');
  if (normalized.length > MAX_VIRTUAL_PATH_LENGTH) {
    throw new Error(
      `Invalid path: normalized path length (${normalized.length}) exceeds maximum of ${MAX_VIRTUAL_PATH_LENGTH} characters.`,
    );
  }

  return normalized;
}

function globToRegExp(glob: string): RegExp {
  const cleaned = glob.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  let regexStr = '^';
  let i = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i];
    if (ch === '*') {
      if (cleaned[i + 1] === '*') {
        if (cleaned[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
          continue;
        }
        regexStr += '.*';
        i += 2;
        continue;
      }
      regexStr += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
      continue;
    }
    regexStr += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  regexStr += '$';
  return new RegExp(regexStr, 'i');
}

function truncateToolOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
  const omitted = text.length - MAX_TOOL_OUTPUT_CHARS;
  return `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n... [truncated ${omitted} chars]`;
}

function splitLines(content: string): string[] {
  if (content === '') return [];
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

type DiffOp = { type: 'equal' | 'delete' | 'insert'; line: string };

function computeLineDiffOps(oldLines: string[], newLines: string[]): DiffOp[] {
  const n = oldLines.length;
  const m = newLines.length;

  // Trim identical prefix & suffix to shrink DP table dramatically
  let prefix = 0;
  while (prefix < n && prefix < m && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    oldLines[n - 1 - suffix] === newLines[m - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midOld = oldLines.slice(prefix, n - suffix);
  const midNew = newLines.slice(prefix, m - suffix);
  const aLen = midOld.length;
  const bLen = midNew.length;

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: 'equal', line: oldLines[i] });
  }

  if (aLen === 0) {
    for (const line of midNew) ops.push({ type: 'insert', line });
  } else if (bLen === 0) {
    for (const line of midOld) ops.push({ type: 'delete', line });
  } else if (aLen > MAX_LCS_LINES || bLen > MAX_LCS_LINES || aLen * bLen > 1_500_000) {
    // Bounded fallback for very large files
    for (const line of midOld) ops.push({ type: 'delete', line });
    for (const line of midNew) ops.push({ type: 'insert', line });
  } else {
    const stride = bLen + 1;
    const dp = new Int32Array((aLen + 1) * stride);
    for (let i = aLen - 1; i >= 0; i -= 1) {
      for (let j = bLen - 1; j >= 0; j -= 1) {
        if (midOld[i] === midNew[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + (j + 1)];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < aLen && j < bLen) {
      if (midOld[i] === midNew[j]) {
        ops.push({ type: 'equal', line: midOld[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({ type: 'delete', line: midOld[i] });
        i += 1;
      } else {
        ops.push({ type: 'insert', line: midNew[j] });
        j += 1;
      }
    }
    while (i < aLen) {
      ops.push({ type: 'delete', line: midOld[i] });
      i += 1;
    }
    while (j < bLen) {
      ops.push({ type: 'insert', line: midNew[j] });
      j += 1;
    }
  }

  for (let k = n - suffix; k < n; k += 1) {
    ops.push({ type: 'equal', line: oldLines[k] });
  }

  return ops;
}

function formatUnifiedFileDiff(
  filePath: string,
  oldContent: string | undefined,
  newContent: string | undefined,
  contextLines = 3,
): string {
  const oldLines = oldContent !== undefined ? splitLines(oldContent) : [];
  const newLines = newContent !== undefined ? splitLines(newContent) : [];
  const headerOld = oldContent === undefined ? '--- /dev/null' : `--- a/${filePath}`;
  const headerNew = newContent === undefined ? '+++ /dev/null' : `+++ b/${filePath}`;

  if (oldContent === undefined) {
    const body = newLines.map((l) => `+${l}`);
    const count = newLines.length;
    return [headerOld, headerNew, `@@ -0,0 +${count > 0 ? 1 : 0},${count} @@`, ...body].join('\n');
  }
  if (newContent === undefined) {
    const body = oldLines.map((l) => `-${l}`);
    const count = oldLines.length;
    return [headerOld, headerNew, `@@ -${count > 0 ? 1 : 0},${count} +0,0 @@`, ...body].join('\n');
  }

  const ops = computeLineDiffOps(oldLines, newLines);
  // Build annotated indices to locate changed blocks
  const annotated: Array<{ op: DiffOp; oldLine: number; newLine: number }> = [];
  let oldCursor = 1;
  let newCursor = 1;
  for (const op of ops) {
    annotated.push({ op, oldLine: oldCursor, newLine: newCursor });
    if (op.type === 'equal') {
      oldCursor += 1;
      newCursor += 1;
    } else if (op.type === 'delete') {
      oldCursor += 1;
    } else {
      newCursor += 1;
    }
  }

  const changeIndices: number[] = [];
  for (let idx = 0; idx < annotated.length; idx += 1) {
    if (annotated[idx].op.type !== 'equal') {
      changeIndices.push(idx);
    }
  }
  if (changeIndices.length === 0) {
    return '';
  }

  // Merge adjacent hunks within 2 * contextLines
  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(annotated.length - 1, idx + contextLines);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const lines: string[] = [headerOld, headerNew];
  for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;
    const hunkBody: string[] = [];
    const first = annotated[hunk.start];
    const oldStart = first.oldLine;
    const newStart = first.newLine;

    for (let idx = hunk.start; idx <= hunk.end; idx += 1) {
      const { op } = annotated[idx];
      if (op.type === 'equal') {
        oldCount += 1;
        newCount += 1;
        hunkBody.push(` ${op.line}`);
      } else if (op.type === 'delete') {
        oldCount += 1;
        hunkBody.push(`-${op.line}`);
      } else {
        newCount += 1;
        hunkBody.push(`+${op.line}`);
      }
    }

    const oldRange = oldCount === 0 ? `${Math.max(0, oldStart - 1)},0` : `${oldStart},${oldCount}`;
    const newRange = newCount === 0 ? `${Math.max(0, newStart - 1)},0` : `${newStart},${newCount}`;
    lines.push(`@@ -${oldRange} +${newRange} @@`);
    lines.push(...hunkBody);
  }

  return lines.join('\n');
}

export class VirtualCodingWorkspace {
  private readonly initialFiles = new Map<string, string>();
  private readonly currentFiles = new Map<string, string>();
  private readonly hallucinatedPaths = new Set<string>();
  private toolCallsCount = 0;
  private toolErrorsCount = 0;

  constructor(initialFiles: readonly EvalWorkspaceFile[]) {
    if (initialFiles.length > MAX_WORKSPACE_FILES) {
      throw new Error(
        `Workspace exceeds maximum file limit of ${MAX_WORKSPACE_FILES} files.`,
      );
    }
    for (const file of initialFiles) {
      const normalized = normalizeVirtualPath(file.path);
      if (file.content.length > MAX_WORKSPACE_FILE_CHARS) {
        throw new Error(
          `File '${normalized}' exceeds maximum size of ${MAX_WORKSPACE_FILE_CHARS} chars.`,
        );
      }
      this.initialFiles.set(normalized, file.content);
      this.currentFiles.set(normalized, file.content);
    }
  }

  hasFile(rawPath: string): boolean {
    try {
      const normalized = normalizeVirtualPath(rawPath);
      return this.currentFiles.has(normalized);
    } catch {
      return false;
    }
  }

  getFile(rawPath: string): string | undefined {
    const normalized = normalizeVirtualPath(rawPath);
    return this.currentFiles.get(normalized);
  }

  listFiles(dir?: string): string[] {
    const prefix = dir ? normalizeVirtualPath(dir, { allowRoot: true }) : '';
    const allPaths = [...this.currentFiles.keys()].sort();
    if (!prefix) return allPaths;
    const dirPrefix = `${prefix}/`;
    return allPaths.filter((p) => p === prefix || p.startsWith(dirPrefix));
  }

  getHallucinatedPaths(): string[] {
    return [...this.hallucinatedPaths].sort();
  }

  getToolStats(): VirtualWorkspaceToolStats {
    return {
      toolCallsCount: this.toolCallsCount,
      toolErrorsCount: this.toolErrorsCount,
      hallucinatedPathCount: this.hallucinatedPaths.size,
    };
  }

  getInitialFiles(): EvalWorkspaceFile[] {
    return [...this.initialFiles.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, content]) => ({ path, content }));
  }

  snapshotFiles(): EvalWorkspaceFile[] {
    return [...this.currentFiles.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, content]) => ({ path, content }));
  }

  getChangedFiles(): VirtualWorkspaceChange[] {
    const allPaths = new Set<string>([
      ...this.initialFiles.keys(),
      ...this.currentFiles.keys(),
    ]);
    const changes: VirtualWorkspaceChange[] = [];
    for (const filePath of [...allPaths].sort()) {
      const initial = this.initialFiles.get(filePath);
      const current = this.currentFiles.get(filePath);
      if (initial === undefined && current !== undefined) {
        changes.push({ path: filePath, status: 'added' });
      } else if (initial !== undefined && current === undefined) {
        changes.push({ path: filePath, status: 'deleted' });
      } else if (initial !== current) {
        changes.push({ path: filePath, status: 'modified' });
      }
    }
    return changes;
  }

  computeUnifiedDiff(): string {
    const changes = this.getChangedFiles();
    if (changes.length === 0) return '';
    const sections: string[] = [];
    for (const change of changes) {
      const diff = formatUnifiedFileDiff(
        change.path,
        this.initialFiles.get(change.path),
        this.currentFiles.get(change.path),
      );
      if (diff) sections.push(diff);
    }
    return sections.join('\n');
  }

  async executeToolCall(
    name: string,
    args: Record<string, unknown> = {},
    runVerifierFn?: RunVerifierCallback,
  ): Promise<VirtualToolExecutionResult> {
    this.toolCallsCount += 1;
    let result: VirtualToolExecutionResult;

    try {
      switch (name) {
        case 'list_files':
          result = this.handleListFiles(args);
          break;
        case 'read_file':
          result = this.handleReadFile(args);
          break;
        case 'search_code':
          result = this.handleSearchCode(args);
          break;
        case 'edit_file':
          result = this.handleEditFile(args);
          break;
        case 'write_file':
          result = this.handleWriteFile(args);
          break;
        case 'run_tests':
          result = await this.handleRunTests(runVerifierFn);
          break;
        default:
          result = {
            ok: false,
            output: `Unknown tool '${name}'. Available tools: list_files, read_file, search_code, edit_file, write_file, run_tests.`,
          };
          break;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      result = { ok: false, output: `Tool error (${name}): ${message}` };
    }

    if (!result.ok) {
      this.toolErrorsCount += 1;
    }
    if (result.hallucinatedPath) {
      this.hallucinatedPaths.add(result.hallucinatedPath);
    }
    return result;
  }

  private handleListFiles(args: Record<string, unknown>): VirtualToolExecutionResult {
    const dir = typeof args.dir === 'string' ? args.dir : undefined;
    const files = this.listFiles(dir);
    if (files.length === 0) {
      return {
        ok: true,
        output: dir ? `No files found under '${dir}'.` : 'Workspace is empty.',
      };
    }
    return {
      ok: true,
      output: files.join('\n'),
    };
  }

  private handleReadFile(args: Record<string, unknown>): VirtualToolExecutionResult {
    if (typeof args.path !== 'string' || !args.path.trim()) {
      return { ok: false, output: "Missing required argument 'path' for read_file." };
    }
    const normalized = normalizeVirtualPath(args.path);
    const content = this.currentFiles.get(normalized);
    if (content === undefined) {
      return {
        ok: false,
        output: `File not found: '${normalized}'. Use list_files to inspect existing workspace files.`,
        hallucinatedPath: normalized,
      };
    }

    const lines = content.replace(/\r\n/g, '\n').split('\n');
    const totalLines = lines.length;

    let startLine = 1;
    let endLine = totalLines;

    if (args.start_line !== undefined) {
      const parsed = Number(args.start_line);
      if (!Number.isInteger(parsed) || parsed < 1) {
        return { ok: false, output: 'Invalid start_line: must be a positive integer.' };
      }
      startLine = parsed;
    }
    if (args.end_line !== undefined) {
      const parsed = Number(args.end_line);
      if (!Number.isInteger(parsed) || parsed < 1) {
        return { ok: false, output: 'Invalid end_line: must be a positive integer.' };
      }
      endLine = Math.min(totalLines, parsed);
    }
    if (startLine > totalLines) {
      return {
        ok: false,
        output: `start_line (${startLine}) exceeds file length (${totalLines} lines) for '${normalized}'.`,
      };
    }
    if (endLine < startLine) {
      return {
        ok: false,
        output: `end_line (${endLine}) must be >= start_line (${startLine}).`,
      };
    }

    const slice = lines.slice(startLine - 1, endLine);
    const formatted = slice
      .map((line, idx) => `${startLine + idx}: ${line}`)
      .join('\n');

    return {
      ok: true,
      output: truncateToolOutput(
        `File: ${normalized} (lines ${startLine}-${endLine} of ${totalLines})\n${formatted}`,
      ),
    };
  }

  private handleSearchCode(args: Record<string, unknown>): VirtualToolExecutionResult {
    if (typeof args.query !== 'string' || !args.query.trim()) {
      return { ok: false, output: "Missing required argument 'query' for search_code." };
    }
    const query = args.query.trim();
    if (query.length > 200) {
      return { ok: false, output: 'Search query exceeds maximum length of 200 characters.' };
    }

    let globRe: RegExp | null = null;
    if (typeof args.glob === 'string' && args.glob.trim()) {
      globRe = globToRegExp(args.glob);
    }

    let matcher: (line: string) => boolean;
    try {
      const re = new RegExp(query, 'i');
      matcher = (line: string) => re.test(line);
    } catch {
      const lower = query.toLowerCase();
      matcher = (line: string) => line.toLowerCase().includes(lower);
    }

    const matches: string[] = [];
    const sortedPaths = [...this.currentFiles.keys()].sort();
    for (const filePath of sortedPaths) {
      if (globRe && !globRe.test(filePath)) continue;
      const content = this.currentFiles.get(filePath) ?? '';
      const lines = content.replace(/\r\n/g, '\n').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (matcher(lines[i])) {
          matches.push(`${filePath}:${i + 1}: ${lines[i].trimEnd()}`);
          if (matches.length >= MAX_SEARCH_MATCHES) {
            matches.push(`... [capped at ${MAX_SEARCH_MATCHES} matches]`);
            return { ok: true, output: truncateToolOutput(matches.join('\n')) };
          }
        }
      }
    }

    if (matches.length === 0) {
      return { ok: true, output: `No matches found for '${query}'.` };
    }
    return { ok: true, output: truncateToolOutput(matches.join('\n')) };
  }

  private handleEditFile(args: Record<string, unknown>): VirtualToolExecutionResult {
    if (typeof args.path !== 'string' || !args.path.trim()) {
      return { ok: false, output: "Missing required argument 'path' for edit_file." };
    }
    if (typeof args.target !== 'string' || args.target.length === 0) {
      return {
        ok: false,
        output: "Missing or empty argument 'target' for edit_file. Provide an exact snippet to replace.",
      };
    }
    if (typeof args.replacement !== 'string') {
      return { ok: false, output: "Missing required argument 'replacement' for edit_file." };
    }

    const normalized = normalizeVirtualPath(args.path);
    const existing = this.currentFiles.get(normalized);
    if (existing === undefined) {
      return {
        ok: false,
        output: `Cannot edit non-existent file '${normalized}'. Use list_files to verify paths or write_file to create a new file.`,
        hallucinatedPath: normalized,
      };
    }

    const target = args.target;
    const replacement = args.replacement;

    // Count non-overlapping exact occurrences
    const matchPositions: number[] = [];
    let searchFrom = 0;
    while (searchFrom <= existing.length) {
      const idx = existing.indexOf(target, searchFrom);
      if (idx === -1) break;
      matchPositions.push(idx);
      searchFrom = idx + target.length;
    }

    if (matchPositions.length === 0) {
      return {
        ok: false,
        output: `Edit failed: target snippet not found in '${normalized}'. Re-read the file with read_file and provide an exact verbatim match including whitespace.`,
      };
    }
    if (matchPositions.length > 1) {
      return {
        ok: false,
        output: `Edit failed: target snippet is ambiguous in '${normalized}' (matched ${matchPositions.length} occurrences). Include more surrounding lines so target matches uniquely.`,
      };
    }

    const pos = matchPositions[0];
    const updated =
      existing.slice(0, pos) + replacement + existing.slice(pos + target.length);
    if (updated.length > MAX_WORKSPACE_FILE_CHARS) {
      return {
        ok: false,
        output: `Edit failed: resulting file '${normalized}' exceeds maximum size of ${MAX_WORKSPACE_FILE_CHARS} characters.`,
      };
    }

    this.currentFiles.set(normalized, updated);
    const updatedLineCount = updated.split('\n').length;
    return {
      ok: true,
      output: `Edited '${normalized}' cleanly (1 occurrence replaced; ${updatedLineCount} lines total).`,
    };
  }

  private handleWriteFile(args: Record<string, unknown>): VirtualToolExecutionResult {
    if (typeof args.path !== 'string' || !args.path.trim()) {
      return { ok: false, output: "Missing required argument 'path' for write_file." };
    }
    if (typeof args.content !== 'string') {
      return { ok: false, output: "Missing required argument 'content' for write_file." };
    }

    const normalized = normalizeVirtualPath(args.path);
    if (args.content.length > MAX_WORKSPACE_FILE_CHARS) {
      return {
        ok: false,
        output: `Write failed: content for '${normalized}' exceeds maximum size of ${MAX_WORKSPACE_FILE_CHARS} characters.`,
      };
    }

    const existed = this.currentFiles.has(normalized);
    if (!existed && this.currentFiles.size >= MAX_WORKSPACE_FILES) {
      return {
        ok: false,
        output: `Write failed: workspace already reached maximum limit of ${MAX_WORKSPACE_FILES} files.`,
      };
    }

    this.currentFiles.set(normalized, args.content);
    const lineCount = args.content === '' ? 0 : args.content.split('\n').length;
    return {
      ok: true,
      output: `${existed ? 'Updated' : 'Created'} '${normalized}' (${lineCount} lines, ${args.content.length} chars).`,
    };
  }

  private async handleRunTests(
    runVerifierFn?: RunVerifierCallback,
  ): Promise<VirtualToolExecutionResult> {
    if (!runVerifierFn) {
      return {
        ok: false,
        output: 'Test runner is not configured for this evaluation trial.',
      };
    }
    const raw = await runVerifierFn();
    if (typeof raw === 'string') {
      return { ok: true, output: truncateToolOutput(raw) };
    }
    return {
      ok: Boolean(raw.ok),
      output: truncateToolOutput(raw.output),
      ...(raw.hallucinatedPath ? { hallucinatedPath: raw.hallucinatedPath } : {}),
    };
  }
}
