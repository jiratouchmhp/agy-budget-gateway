'use strict';

/**
 * Configures OpenAI Codex (CLI, VS Code extension, and Desktop app) to route
 * requests through the local loopback proxy.
 *
 * Codex reads `config.toml` (under `CODEX_HOME` when set to an absolute path,
 * otherwise `~/.codex/config.toml`). We write marker-delimited root and provider
 * blocks, keep the derived key in a separate `0600` file, and configure `[auth]`
 * to execute a small helper that prints `<key>.<base64url(cwd)>` so no secret
 * sits inside `config.toml`.
 *
 * `client/agy-connect/codex_cli.go` uses the same file format, markers, and paths.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BRAND_NAME } = require('./brand');
const {
  parseJsonObjectOrNull,
  readFileOrNull,
  stableJsonStringify,
  writeFileAtomic,
} = require('./jsonFiles');
const { pruneDeadLeases } = require('./sessionLease');

const CODEX_SURFACE = 'codex';
const CODEX_CLI_SURFACE = 'codex-cli';
const CODEX_VSCODE_SURFACE = 'codex-vscode';
const PROVIDER_ID = 'company_gateway';
const PROVIDER_NAME = BRAND_NAME;
const KEY_FILENAME = 'codex.key';
const CATALOG_FILENAME = 'codex-models.json';
const STATE_FILENAME = 'codex.json';
const AUTH_TIMEOUT_MS = 5000;
const AUTH_REFRESH_INTERVAL_MS = 60000;
const DEFAULT_CONTEXT_WINDOW = 128000;
const MODEL_DESCRIPTION = `Company-approved model routed via ${BRAND_NAME}`;

const ROOT_BEGIN_MARKER = '# BEGIN AI ENTERPRISE GATEWAY ROOT (managed)';
const ROOT_END_MARKER = '# END AI ENTERPRISE GATEWAY ROOT (managed)';
const PROVIDER_BEGIN_MARKER = '# BEGIN AI ENTERPRISE GATEWAY PROVIDER (managed)';
const PROVIDER_END_MARKER = '# END AI ENTERPRISE GATEWAY PROVIDER (managed)';
const PREV_LINE_PREFIX = '# agy-managed-prev: ';

const ALL_MANAGED_ROOT_KEYS = Object.freeze([
  'model_provider',
  'model',
  'model_reasoning_effort',
  'model_catalog_json',
]);
const MANAGED_ROOT_KEY_SET = new Set(ALL_MANAGED_ROOT_KEYS);

const VALID_REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const DEFAULT_REASONING_LEVELS = Object.freeze(['low', 'medium', 'high']);
const EFFORT_DESCRIPTIONS = Object.freeze({
  low: 'Fast responses with lighter reasoning',
  medium: 'Balanced speed and reasoning depth',
  high: 'Deeper reasoning for complex tasks',
  xhigh: 'Maximum reasoning depth for the hardest tasks',
});

const POSIX_AUTH_SCRIPT =
  'printf \'%s.%s\\n\' "$(cat "$1")" "$(printf \'%s\' "$(pwd)" | base64 | tr \'+/\' \'-_\' | tr -d \'=\\n\')"';
const WINDOWS_AUTH_SCRIPT_PREFIX = "$k=(Get-Content -LiteralPath '";
const WINDOWS_AUTH_SCRIPT_SUFFIX =
  "' -Raw).Trim(); $b=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Location).Path)).TrimEnd('=').Replace('+','-').Replace('/','_'); Write-Output ($k+'.'+$b)";
// PowerShell treats U+2018-U+201B as single-quote delimiters alongside ASCII `'`.
const UNSAFE_POWERSHELL_KEY_PATH_RE = /[\0\r\n\u2018\u2019\u201A\u201B]/;

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const trimOrNull = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

function getCodexFiles(homeDir) {
  const folder = path.join(homeDir, '.config', 'antigravity');
  return {
    key: path.join(folder, KEY_FILENAME),
    catalog: path.join(folder, CATALOG_FILENAME),
    state: path.join(folder, STATE_FILENAME),
  };
}

const getAbsolute = (value) =>
  typeof value === 'string' && value.length > 0 && !value.includes('\0') && path.isAbsolute(value)
    ? value
    : null;

function findCodexConfigPath(homeDir, env = {}) {
  const folder = getAbsolute(env && env.CODEX_HOME) || path.join(homeDir, '.codex');
  return path.join(folder, 'config.toml');
}

/** Derived so every process with the local secret can verify it without exposing that secret. */
function deriveCodexKey(localSecret) {
  return crypto.createHmac('sha256', localSecret).update('codex').digest('hex');
}

function resolveCodexSurface(userAgent) {
  const ua = String(userAgent || '').toLowerCase();
  if (ua.includes('codex_vscode') || ua.includes('codex-vscode')) {
    return CODEX_VSCODE_SURFACE;
  }
  return CODEX_CLI_SURFACE;
}

function isCodexSurface(surface) {
  return (
    surface === CODEX_CLI_SURFACE ||
    surface === CODEX_VSCODE_SURFACE ||
    surface === CODEX_SURFACE
  );
}

/**
 * Escapes a string for placement inside a TOML 1.0 basic string (`"..."`).
 * @param {string} value
 * @returns {string}
 */
function escapeTomlString(value) {
  const str = String(value);
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code === 0x5c) out += '\\\\';
    else if (code === 0x22) out += '\\"';
    else if (code === 0x08) out += '\\b';
    else if (code === 0x09) out += '\\t';
    else if (code === 0x0a) out += '\\n';
    else if (code === 0x0c) out += '\\f';
    else if (code === 0x0d) out += '\\r';
    else if (code < 0x20 || code === 0x7f) {
      out += `\\u${code.toString(16).toUpperCase().padStart(4, '0')}`;
    } else {
      out += str[i];
    }
  }
  return out;
}

function formatTomlString(value) {
  return `"${escapeTomlString(value)}"`;
}

/**
 * Returns the exact `[model_providers.company_gateway.auth]` executable and argv.
 * On POSIX, passes `keyPath` as a separate argv element to `/bin/sh -c`.
 * On Windows, embeds `keyPath` inside a single-quoted PowerShell `-LiteralPath` literal
 * (doubling `'`) because Windows PowerShell 5.1 `-Command` joins trailing arguments with
 * spaces instead of populating `$args[0]`. Rejects control/Unicode-quote characters that
 * cannot be safely enclosed in a PowerShell single-quoted string.
 *
 * @param {string} keyPath
 * @param {string} [platform]
 * @returns {{ command: string, args: string[] }}
 */
function getCodexAuthCommand(keyPath, platform = process.platform) {
  const key = String(keyPath);
  if (platform === 'win32') {
    if (UNSAFE_POWERSHELL_KEY_PATH_RE.test(key)) {
      throw new Error('Codex key path contains characters unsafe for PowerShell quoting');
    }
    const escapedKeyPath = key.replace(/'/g, "''");
    return {
      command: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `${WINDOWS_AUTH_SCRIPT_PREFIX}${escapedKeyPath}${WINDOWS_AUTH_SCRIPT_SUFFIX}`,
      ],
    };
  }
  return {
    command: '/bin/sh',
    args: ['-c', POSIX_AUTH_SCRIPT, '_', key],
  };
}

/**
 * Normalizes broker `codexSettings` fail-closed (disabled unless `enabled === true`).
 * @param {unknown} raw
 */
function normalizeCodexSettings(raw) {
  if (!isObject(raw)) return null;
  const effortRaw = trimOrNull(raw.reasoningEffort);
  const effortLower = effortRaw ? effortRaw.toLowerCase() : null;
  return {
    enabled: raw.enabled === true,
    defaultModelId: trimOrNull(raw.defaultModelId),
    reasoningEffort: effortLower && VALID_REASONING_EFFORTS.has(effortLower) ? effortLower : null,
  };
}

function resolveContextWindow(model) {
  const maxIn = Number(model.maxInputTokens);
  const maxOut = Number(model.maxOutputTokens);
  if (Number.isFinite(maxIn) && maxIn > 0 && Number.isFinite(maxOut) && maxOut >= 0) {
    return Math.floor(maxIn + maxOut);
  }
  const cw = Number(model.contextWindow ?? model.context_window);
  if (Number.isFinite(cw) && cw > 0) {
    return Math.floor(cw);
  }
  return DEFAULT_CONTEXT_WINDOW;
}

/**
 * Builds the `codex-models.json` catalog object, or returns null when no valid models remain.
 * @param {unknown} models
 */
function buildCodexModelsCatalog(models) {
  if (!Array.isArray(models) || models.length === 0) return null;
  const seen = new Set();
  const entries = [];
  for (const item of models) {
    if (typeof item === 'string') {
      const slug = item.trim();
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      entries.push({
        slug,
        display_name: slug,
        description: MODEL_DESCRIPTION,
        context_window: DEFAULT_CONTEXT_WINDOW,
        default_reasoning_level: 'medium',
        supported_reasoning_levels: DEFAULT_REASONING_LEVELS.map((effort) => ({
          effort,
          description: EFFORT_DESCRIPTIONS[effort],
        })),
      });
      continue;
    }
    if (!isObject(item)) continue;
    if (item.supportsTools === false || item.supports_tools === false) continue;
    const slug = trimOrNull(item.id) || trimOrNull(item.modelId) || trimOrNull(item.slug);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);

    const displayName =
      trimOrNull(item.name) || trimOrNull(item.displayName) || trimOrNull(item.display_name) || slug;
    const contextWindow = resolveContextWindow(item);

    const hasExplicitLevels =
      Array.isArray(item.effortLevels) || Array.isArray(item.effort_levels);
    const rawLevels = Array.isArray(item.effortLevels)
      ? item.effortLevels
      : Array.isArray(item.effort_levels)
        ? item.effort_levels
        : null;

    let levels = [];
    if (rawLevels) {
      const levelSet = new Set();
      for (const lvl of rawLevels) {
        if (typeof lvl !== 'string') continue;
        const norm = lvl.trim().toLowerCase();
        if (VALID_REASONING_EFFORTS.has(norm) && !levelSet.has(norm)) {
          levelSet.add(norm);
          levels.push(norm);
        }
      }
    } else if (!hasExplicitLevels) {
      levels = [...DEFAULT_REASONING_LEVELS];
    }

    const entry = {
      slug,
      display_name: displayName,
      description: MODEL_DESCRIPTION,
      context_window: contextWindow,
    };
    if (levels.length > 0) {
      const rawDefault = trimOrNull(item.defaultEffort || item.default_effort);
      const defaultLower = rawDefault ? rawDefault.toLowerCase() : null;
      entry.default_reasoning_level =
        defaultLower && levels.includes(defaultLower)
          ? defaultLower
          : levels.includes('medium')
            ? 'medium'
            : levels[0];
      entry.supported_reasoning_levels = levels.map((effort) => ({
        effort,
        description: EFFORT_DESCRIPTIONS[effort],
      }));
    }
    entries.push(entry);
  }
  if (entries.length === 0) return null;
  return { models: entries };
}

function decodeUtf8Strict(bytes) {
  if (bytes === null) return '';
  try {
    return STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    return null;
  }
}

function splitLines(text) {
  if (!text) return [];
  const trimmed = text.endsWith('\r\n')
    ? text.slice(0, -2)
    : text.endsWith('\n')
      ? text.slice(0, -1)
      : text;
  if (trimmed === '') return [];
  return trimmed.split(/\r?\n/);
}

function joinLines(lines) {
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

function normalizeForCompare(text) {
  const lf = String(text).replace(/\r\n/g, '\n');
  return lf.endsWith('\n') ? lf.slice(0, -1) : lf;
}

/**
 * Tracks TOML multiline basic (`"""`) and literal (`'''`) string state across lines.
 * @param {string} line
 * @param {null | '"""' | "'''"} state
 * @returns {null | '"""' | "'''"}
 */
function advanceMultilineState(line, state) {
  let current = state;
  let single = null;
  let i = 0;
  while (i < line.length) {
    if (current === '"""') {
      if (line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith('"""', i)) {
        let run = 3;
        while (i + run < line.length && line[i + run] === '"' && run < 5) {
          run += 1;
        }
        current = null;
        i += run;
        continue;
      }
      i += 1;
      continue;
    }
    if (current === "'''") {
      if (line.startsWith("'''", i)) {
        let run = 3;
        while (i + run < line.length && line[i + run] === "'" && run < 5) {
          run += 1;
        }
        current = null;
        i += run;
        continue;
      }
      i += 1;
      continue;
    }
    if (single === '"') {
      if (line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line[i] === '"') single = null;
      i += 1;
      continue;
    }
    if (single === "'") {
      if (line[i] === "'") single = null;
      i += 1;
      continue;
    }
    if (line[i] === '#') break;
    if (line.startsWith('"""', i)) {
      current = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      current = "'''";
      i += 3;
      continue;
    }
    if (line[i] === '"' || line[i] === "'") {
      single = line[i];
    }
    i += 1;
  }
  return current;
}

function stripTomlCommentOutsideQuotes(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlDottedKey(raw) {
  const segments = [];
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && (raw[i] === ' ' || raw[i] === '\t')) i += 1;
    if (i >= len) return null;
    let seg = '';
    if (raw[i] === '"') {
      i += 1;
      let closed = false;
      while (i < len) {
        if (raw[i] === '\\' && i + 1 < len) {
          const esc = raw[i + 1];
          if (esc === '"' || esc === '\\') seg += esc;
          else if (esc === 't') seg += '\t';
          else if (esc === 'n') seg += '\n';
          else if (esc === 'r') seg += '\r';
          else seg += esc;
          i += 2;
          continue;
        }
        if (raw[i] === '"') {
          closed = true;
          i += 1;
          break;
        }
        seg += raw[i];
        i += 1;
      }
      if (!closed) return null;
    } else if (raw[i] === "'") {
      i += 1;
      const end = raw.indexOf("'", i);
      if (end < 0) return null;
      seg = raw.slice(i, end);
      i = end + 1;
    } else {
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/.test(raw[i])) i += 1;
      if (i === start) return null;
      seg = raw.slice(start, i);
    }
    segments.push(seg);
    while (i < len && (raw[i] === ' ' || raw[i] === '\t')) i += 1;
    if (i === len) break;
    if (raw[i] !== '.') return null;
    i += 1;
  }
  return segments.length > 0 ? segments : null;
}

function parseTableHeader(line) {
  const trimmed = stripTomlCommentOutsideQuotes(line).trim();
  if (trimmed.startsWith('[[') && trimmed.endsWith(']]') && trimmed.length > 4) {
    return parseTomlDottedKey(trimmed.slice(2, -2).trim());
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']') && !trimmed.startsWith('[[') && trimmed.length > 2) {
    return parseTomlDottedKey(trimmed.slice(1, -1).trim());
  }
  return null;
}

function extractAssignmentSegments(line) {
  const code = stripTomlCommentOutsideQuotes(line);
  let quote = null;
  let eqIdx = -1;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '=') {
      eqIdx = i;
      break;
    }
  }
  if (eqIdx <= 0) return null;
  return parseTomlDottedKey(code.slice(0, eqIdx).trim());
}

function extractRootAssignmentKey(line) {
  const segs = extractAssignmentSegments(line);
  return segs && segs.length === 1 ? segs[0] : null;
}

function parseManagedMarkers(lines) {
  const rootBegins = [];
  const rootEnds = [];
  const providerBegins = [];
  const providerEnds = [];
  let mlState = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (mlState === null) {
      const trimmed = line.trim();
      if (trimmed === ROOT_BEGIN_MARKER) rootBegins.push(i);
      else if (trimmed === ROOT_END_MARKER) rootEnds.push(i);
      else if (trimmed === PROVIDER_BEGIN_MARKER) providerBegins.push(i);
      else if (trimmed === PROVIDER_END_MARKER) providerEnds.push(i);
    }
    mlState = advanceMultilineState(line, mlState);
  }

  const parsePair = (begins, ends) => {
    if (begins.length === 0 && ends.length === 0) return { span: null, malformed: false };
    if (begins.length !== 1 || ends.length !== 1 || ends[0] <= begins[0]) {
      return { span: null, malformed: true };
    }
    return { span: { begin: begins[0], end: ends[0] }, malformed: false };
  };

  const root = parsePair(rootBegins, rootEnds);
  const provider = parsePair(providerBegins, providerEnds);
  if (root.malformed || provider.malformed) {
    return { rootSpan: null, providerSpan: null, malformed: true };
  }
  if (root.span && provider.span) {
    const overlaps =
      root.span.begin <= provider.span.end && provider.span.begin <= root.span.end;
    if (overlaps) {
      return { rootSpan: null, providerSpan: null, malformed: true };
    }
  }
  return { rootSpan: root.span, providerSpan: provider.span, malformed: false };
}

function hasUnmanagedProviderConflict(lines, providerSpan) {
  let mlState = null;
  let currentTable = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const inProvider = Boolean(
      providerSpan && i >= providerSpan.begin && i <= providerSpan.end,
    );
    if (mlState === null) {
      const header = parseTableHeader(line);
      if (header) {
        currentTable = header;
        if (!inProvider && header.length >= 2 && header[0] === 'model_providers' && header[1] === PROVIDER_ID) {
          return true;
        }
      } else if (!inProvider) {
        const segs = extractAssignmentSegments(line);
        if (segs) {
          const full = [...currentTable, ...segs];
          if (full.length >= 2 && full[0] === 'model_providers' && full[1] === PROVIDER_ID) {
            return true;
          }
        }
      }
    }
    mlState = advanceMultilineState(line, mlState);
  }
  return false;
}

function stripManagedBlocks(lines, rootSpan, providerSpan) {
  const out = [...lines];
  const spans = [];
  if (rootSpan) spans.push({ kind: 'root', ...rootSpan });
  if (providerSpan) spans.push({ kind: 'provider', ...providerSpan });
  spans.sort((a, b) => b.begin - a.begin);

  for (const span of spans) {
    let start = span.begin;
    let end = span.end;
    if (span.kind === 'provider') {
      if (start > 0 && out[start - 1] === '') {
        start -= 1;
      }
    } else if (span.kind === 'root') {
      if (end + 1 < out.length && out[end + 1] === '') {
        end += 1;
      }
    }
    out.splice(start, end - start + 1);
  }
  return out;
}

function findFirstTableIndex(lines) {
  let mlState = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (mlState === null && parseTableHeader(line) !== null) {
      return i;
    }
    mlState = advanceMultilineState(line, mlState);
  }
  return lines.length;
}

function collectActiveManagedRootKeys(lines, firstTable) {
  const active = new Set();
  let mlState = null;
  for (let i = 0; i < firstTable; i += 1) {
    const line = lines[i];
    if (mlState === null) {
      const key = extractRootAssignmentKey(line);
      if (key && MANAGED_ROOT_KEY_SET.has(key)) {
        active.add(key);
      }
    }
    mlState = advanceMultilineState(line, mlState);
  }
  return active;
}

function uncommentManagedRootLines(lines) {
  const firstTable = findFirstTableIndex(lines);
  const activeUser = collectActiveManagedRootKeys(lines, firstTable);
  const seenPrev = new Set();
  const out = [];
  let mlState = null;
  let prevMode = null; // null | 'uncomment' | 'drop'
  let prevMlState = null;
  let changed = false;

  for (let i = 0; i < firstTable; i += 1) {
    const line = lines[i];
    if (prevMode !== null) {
      if (line.startsWith(PREV_LINE_PREFIX)) {
        const inner = line.slice(PREV_LINE_PREFIX.length);
        prevMlState = advanceMultilineState(inner, prevMlState);
        changed = true;
        if (prevMode === 'uncomment') {
          out.push(inner);
        }
        if (prevMlState === null) prevMode = null;
        continue;
      }
      prevMode = null;
      prevMlState = null;
    }
    if (mlState === null && line.startsWith(PREV_LINE_PREFIX)) {
      const inner = line.slice(PREV_LINE_PREFIX.length);
      const key = extractRootAssignmentKey(inner);
      if (key && MANAGED_ROOT_KEY_SET.has(key)) {
        const nextPrevMl = advanceMultilineState(inner, null);
        if (activeUser.has(key) || seenPrev.has(key)) {
          changed = true;
          if (nextPrevMl !== null) {
            prevMode = 'drop';
            prevMlState = nextPrevMl;
          }
          continue;
        }
        seenPrev.add(key);
        out.push(inner);
        changed = true;
        if (nextPrevMl !== null) {
          prevMode = 'uncomment';
          prevMlState = nextPrevMl;
        }
        continue;
      }
    }
    out.push(line);
    mlState = advanceMultilineState(line, mlState);
  }
  for (let i = firstTable; i < lines.length; i += 1) {
    out.push(lines[i]);
  }
  return { lines: out, changed };
}

function commentActiveRootLines(lines, activeKeySet) {
  const out = [...lines];
  const firstTable = findFirstTableIndex(out);
  const commentedLines = [];
  let mlState = null;
  let commentingKey = null;

  for (let i = 0; i < firstTable; i += 1) {
    const line = out[i];
    if (commentingKey !== null) {
      out[i] = `${PREV_LINE_PREFIX}${line}`;
      commentedLines.push({ key: commentingKey, originalLine: line });
      mlState = advanceMultilineState(line, mlState);
      if (mlState === null) commentingKey = null;
      continue;
    }
    if (mlState === null) {
      const key = extractRootAssignmentKey(line);
      if (key && activeKeySet.has(key)) {
        out[i] = `${PREV_LINE_PREFIX}${line}`;
        commentedLines.push({ key, originalLine: line });
        mlState = advanceMultilineState(line, null);
        if (mlState !== null) commentingKey = key;
        continue;
      }
    }
    mlState = advanceMultilineState(line, mlState);
  }
  return { lines: out, commentedLines };
}

function renderRootBlock({ defaultModelId, reasoningEffort, catalogPath }) {
  const lines = [
    ROOT_BEGIN_MARKER,
    `model_provider = ${formatTomlString(PROVIDER_ID)}`,
  ];
  const managedRootKeys = ['model_provider'];
  if (defaultModelId) {
    lines.push(`model = ${formatTomlString(defaultModelId)}`);
    managedRootKeys.push('model');
  }
  if (reasoningEffort) {
    lines.push(`model_reasoning_effort = ${formatTomlString(reasoningEffort)}`);
    managedRootKeys.push('model_reasoning_effort');
  }
  if (catalogPath) {
    lines.push(`model_catalog_json = ${formatTomlString(catalogPath)}`);
    managedRootKeys.push('model_catalog_json');
  }
  lines.push(ROOT_END_MARKER);
  return { lines, managedRootKeys };
}

function renderProviderBlock({ port, keyPath, platform }) {
  const auth = getCodexAuthCommand(keyPath, platform);
  const argsToml = auth.args.map(formatTomlString).join(', ');
  // Omit requires_openai_auth, env_key, and experimental_bearer_token: Codex rejects
  // combining [auth] with those fields, and custom providers default requires_openai_auth = false.
  return [
    PROVIDER_BEGIN_MARKER,
    `[model_providers.${PROVIDER_ID}]`,
    `name = ${formatTomlString(PROVIDER_NAME)}`,
    `base_url = ${formatTomlString(`http://127.0.0.1:${port}/v1`)}`,
    'wire_api = "responses"',
    'supports_websockets = false',
    `http_headers = { "X-AGY-Client-Surface" = ${formatTomlString(CODEX_SURFACE)} }`,
    '',
    `[model_providers.${PROVIDER_ID}.auth]`,
    `command = ${formatTomlString(auth.command)}`,
    `args = [${argsToml}]`,
    `timeout_ms = ${AUTH_TIMEOUT_MS}`,
    `refresh_interval_ms = ${AUTH_REFRESH_INTERVAL_MS}`,
    PROVIDER_END_MARKER,
  ];
}

function extractModelFromRootSpan(lines, rootSpan) {
  if (!rootSpan) return null;
  for (let i = rootSpan.begin + 1; i < rootSpan.end; i += 1) {
    const line = lines[i];
    if (extractRootAssignmentKey(line) !== 'model') continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx < 0) continue;
    const rhs = stripTomlCommentOutsideQuotes(line.slice(eqIdx + 1)).trim();
    if (rhs.startsWith('"') && rhs.endsWith('"')) {
      try {
        const parsed = JSON.parse(rhs);
        return trimOrNull(parsed);
      } catch {
        return null;
      }
    }
    if (rhs.startsWith("'") && rhs.endsWith("'") && rhs.length >= 2) {
      return trimOrNull(rhs.slice(1, -1));
    }
  }
  return null;
}

function readState(statePath) {
  const state = parseJsonObjectOrNull(readFileOrNull(statePath));
  if (!state || typeof state.configPath !== 'string' || !path.isAbsolute(state.configPath)) {
    return null;
  }
  if (state.original !== null && typeof state.original !== 'string') return null;
  const commentedLines = Array.isArray(state.commentedLines)
    ? state.commentedLines
        .filter((item) => isObject(item) && typeof item.key === 'string' && typeof item.originalLine === 'string')
        .map((item) => ({ key: item.key, originalLine: item.originalLine }))
    : [];
  return {
    configPath: state.configPath,
    catalogPath: typeof state.catalogPath === 'string' && state.catalogPath ? state.catalogPath : null,
    original: state.original,
    managedRootKeys: Array.isArray(state.managedRootKeys)
      ? state.managedRootKeys.filter((k) => typeof k === 'string')
      : [],
    commentedLines,
  };
}

/** Resolves a symlink even when its target does not exist yet, keeping the link intact. */
function resolveWriteTarget(filePath) {
  let target = filePath;
  for (let hop = 0; hop < 16; hop += 1) {
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isSymbolicLink()) return target;
      target = path.resolve(path.dirname(target), fs.readlinkSync(target));
    } catch {
      return target;
    }
  }
  return target;
}

/** Writes through a symlink while preserving the existing file mode (default 0600). */
function writeConfig(configPath, content) {
  let target = configPath;
  let mode = 0o600;
  try {
    target = fs.realpathSync(configPath);
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    target = resolveWriteTarget(configPath);
  }
  writeFileAtomic(target, content, mode, 0o700);
}

function deleteIfThere(filePath) {
  fs.rmSync(filePath, { force: true });
}

function removeIfEmpty(folder) {
  try {
    if (!fs.lstatSync(folder).isDirectory()) return;
    fs.rmdirSync(folder);
  } catch {
    // Not there, a symlink/junction, or Codex keeps other files in it
  }
}

function removeEmptyDefaultFolder(homeDir, configPath) {
  const defaultFolder = path.join(homeDir, '.codex');
  if (path.resolve(path.dirname(configPath)) === path.resolve(defaultFolder)) {
    removeIfEmpty(defaultFolder);
  }
}

/**
 * Syncs Codex's `config.toml`, derived key, and optional model catalog with the active
 * local proxy and admin settings. When disabled, removes our managed blocks and restores
 * the original file.
 *
 * @param {{
 *   homeDir?: string,
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   port?: number,
 *   localSecret?: string,
 *   settings?: {
 *     enabled?: boolean,
 *     defaultModelId?: string | null,
 *     reasoningEffort?: string | null,
 *   } | null,
 *   models?: Array<Record<string, any> | string> | null,
 * }} [input]
 * @returns {{ status: 'ready' | 'disabled' | 'skipped_invalid' | 'skipped_conflict', path: string, defaultModelId?: string | null }}
 */
function syncCodexConfig({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  port,
  localSecret,
  settings,
  models = null,
} = {}) {
  const files = getCodexFiles(homeDir);
  const state = readState(files.state);
  const configPath = state ? state.configPath : findCodexConfigPath(homeDir, env);

  if (
    !settings ||
    settings.enabled !== true ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65535 ||
    !localSecret
  ) {
    removeCodexConfig({ homeDir, env });
    return { status: 'disabled', path: configPath };
  }

  const bytes = readFileOrNull(configPath);
  const rawText = decodeUtf8Strict(bytes);
  if (rawText === null) {
    return { status: 'skipped_invalid', path: configPath };
  }

  const lines = splitLines(rawText);
  const { rootSpan, providerSpan, malformed } = parseManagedMarkers(lines);
  if (malformed || hasUnmanagedProviderConflict(lines, providerSpan)) {
    return { status: 'skipped_conflict', path: configPath };
  }

  const hadOurMarkers = Boolean(rootSpan || providerSpan);
  const stripped = stripManagedBlocks(lines, rootSpan, providerSpan);
  const { lines: restoredBody } = uncommentManagedRootLines(stripped);

  const original = state
    ? state.original
    : bytes === null
      ? null
      : hadOurMarkers
        ? restoredBody.length === 0
          ? null
          : joinLines(restoredBody)
        : rawText;

  const defaultModelId = trimOrNull(settings.defaultModelId);
  const effortRaw = trimOrNull(settings.reasoningEffort);
  const effortLower = effortRaw ? effortRaw.toLowerCase() : null;
  const reasoningEffort =
    effortLower && VALID_REASONING_EFFORTS.has(effortLower) ? effortLower : null;

  const catalog = buildCodexModelsCatalog(models);
  const catalogPath = catalog ? files.catalog : null;

  const rootBlock = renderRootBlock({ defaultModelId, reasoningEffort, catalogPath });
  let providerBlockLines;
  try {
    providerBlockLines = renderProviderBlock({ port, keyPath: files.key, platform });
  } catch {
    return { status: 'skipped_invalid', path: configPath };
  }
  const activeKeySet = new Set(rootBlock.managedRootKeys);
  const { lines: commentedBody, commentedLines } = commentActiveRootLines(
    restoredBody,
    activeKeySet,
  );

  const nextLines = [...rootBlock.lines, ''];
  if (commentedBody.length > 0) {
    nextLines.push(...commentedBody, '');
  }
  nextLines.push(...providerBlockLines);
  const nextText = joinLines(nextLines);

  // Write catalog before config.toml when non-empty so model_catalog_json never dangles.
  if (catalog) {
    const catalogText = `${JSON.stringify(catalog, null, 2)}\n`;
    const existingCatalog = readFileOrNull(files.catalog);
    if (!existingCatalog || existingCatalog.toString('utf8') !== catalogText) {
      writeFileAtomic(files.catalog, catalogText, 0o600, 0o700);
    }
  }

  // Write config.toml before the key and state markers so an unwritable file never marks Codex ready.
  if (bytes === null || rawText !== nextText) {
    writeConfig(configPath, nextText);
  }

  if (!catalog) {
    deleteIfThere(files.catalog);
  }

  const keyText = `${deriveCodexKey(localSecret)}\n`;
  const existingKey = readFileOrNull(files.key);
  if (!existingKey || existingKey.toString('utf8') !== keyText) {
    writeFileAtomic(files.key, keyText, 0o600, 0o700);
  }

  const nextState = {
    configPath,
    catalogPath,
    original,
    managedRootKeys: rootBlock.managedRootKeys,
    commentedLines,
  };
  const existingState = readFileOrNull(files.state);
  if (!state || !existingState || stableJsonStringify(nextState) !== stableJsonStringify(state)) {
    writeFileAtomic(files.state, `${JSON.stringify(nextState, null, 2)}\n`, 0o600, 0o700);
  }

  return { status: 'ready', path: configPath, defaultModelId: defaultModelId || null };
}

/**
 * Removes the derived key, model catalog, state file, and managed Codex TOML blocks.
 * Restores the original file byte-for-byte unless the user made edits while signed in.
 *
 * @param {{ homeDir?: string, env?: Record<string, string | undefined>, preserveIfLeaseHeld?: boolean }} [options]
 */
function removeCodexConfig({
  homeDir = os.homedir(),
  env = process.env,
  preserveIfLeaseHeld = false,
} = {}) {
  if (preserveIfLeaseHeld && pruneDeadLeases({ homeDir }).length > 0) {
    return { removed: false, skipped: true, reason: 'lease_held' };
  }

  const files = getCodexFiles(homeDir);
  const state = readState(files.state);
  deleteIfThere(files.key);
  deleteIfThere(files.catalog);

  const configPath = state ? state.configPath : findCodexConfigPath(homeDir, env);
  const bytes = readFileOrNull(configPath);
  let removed = false;

  if (bytes !== null) {
    const rawText = decodeUtf8Strict(bytes);
    if (rawText !== null) {
      const lines = splitLines(rawText);
      const { rootSpan, providerSpan, malformed } = parseManagedMarkers(lines);
      const hasMarkers = !malformed && Boolean(rootSpan || providerSpan);
      if (!malformed && (hasMarkers || Boolean(state))) {
        const stripped = hasMarkers ? stripManagedBlocks(lines, rootSpan, providerSpan) : [...lines];
        const { lines: restoredLines, changed: uncommented } = uncommentManagedRootLines(stripped);
        if (hasMarkers || uncommented) {
          removed = true;
          const restoredText = joinLines(restoredLines);
          if (state && typeof state.original === 'string') {
            if (normalizeForCompare(restoredText) === normalizeForCompare(state.original)) {
              if (rawText !== state.original) {
                writeConfig(configPath, state.original);
              }
            } else if (rawText !== restoredText) {
              writeConfig(configPath, restoredText);
            }
          } else if (restoredText.trim() === '') {
            deleteIfThere(resolveWriteTarget(configPath));
            removeEmptyDefaultFolder(homeDir, configPath);
          } else if (rawText !== restoredText) {
            writeConfig(configPath, restoredText);
          }
        }
      }
    }
  }

  deleteIfThere(files.state);
  return { removed, skipped: false, path: configPath };
}

/**
 * Read-only status check for the sidebar and tests. Never returns key bytes.
 *
 * @param {{ homeDir?: string, env?: Record<string, string | undefined> }} [options]
 */
function inspectCodexConfig({ homeDir = os.homedir(), env = process.env } = {}) {
  const files = getCodexFiles(homeDir);
  const state = readState(files.state);
  const configPath = state ? state.configPath : findCodexConfigPath(homeDir, env);
  const hasKey = fs.existsSync(files.key);
  const hasCatalog = fs.existsSync(files.catalog);
  const hasState = Boolean(state);
  const bytes = readFileOrNull(configPath);

  if (bytes === null) {
    return {
      status: 'disabled',
      path: configPath,
      hasKey,
      hasCatalog,
      hasState,
      configured: false,
      defaultModelId: null,
    };
  }

  const rawText = decodeUtf8Strict(bytes);
  if (rawText === null) {
    return {
      status: 'skipped_invalid',
      path: configPath,
      hasKey,
      hasCatalog,
      hasState,
      configured: false,
      defaultModelId: null,
    };
  }

  const lines = splitLines(rawText);
  const { rootSpan, providerSpan, malformed } = parseManagedMarkers(lines);
  if (malformed || hasUnmanagedProviderConflict(lines, providerSpan)) {
    return {
      status: 'skipped_conflict',
      path: configPath,
      hasKey,
      hasCatalog,
      hasState,
      configured: false,
      defaultModelId: null,
    };
  }

  const configured = hasKey && hasState && Boolean(rootSpan) && Boolean(providerSpan);
  return {
    status: configured ? 'ready' : 'disabled',
    path: configPath,
    hasKey,
    hasCatalog,
    hasState,
    configured,
    defaultModelId: configured ? extractModelFromRootSpan(lines, rootSpan) : null,
  };
}

module.exports = {
  ALL_MANAGED_ROOT_KEYS,
  AUTH_REFRESH_INTERVAL_MS,
  AUTH_TIMEOUT_MS,
  CATALOG_FILENAME,
  CODEX_CLI_SURFACE,
  CODEX_SURFACE,
  CODEX_VSCODE_SURFACE,
  KEY_FILENAME,
  PREV_LINE_PREFIX,
  PROVIDER_BEGIN_MARKER,
  PROVIDER_END_MARKER,
  PROVIDER_ID,
  PROVIDER_NAME,
  ROOT_BEGIN_MARKER,
  ROOT_END_MARKER,
  STATE_FILENAME,
  VALID_REASONING_EFFORTS,
  buildCodexModelsCatalog,
  deriveCodexKey,
  escapeTomlString,
  findCodexConfigPath,
  formatTomlString,
  getCodexAuthCommand,
  getCodexFiles,
  inspectCodexConfig,
  isCodexSurface,
  normalizeCodexSettings,
  removeCodexConfig,
  resolveCodexSurface,
  syncCodexConfig,
};
