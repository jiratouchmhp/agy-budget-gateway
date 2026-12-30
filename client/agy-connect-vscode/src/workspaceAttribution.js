'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_CACHE_TTL_MS = 30 * 1000;
const MAX_WALK_DEPTH = 64;
const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const MAX_PROJECT_FILE_BYTES = 4 * 1024;

const REPO_SLUG_CHARSET_RE = /^[a-zA-Z0-9._/-]+$/;
const PROJECT_TAG_CHARSET_RE = /^[a-zA-Z0-9._:-]+$/;
const LANGUAGE_ID_CHARSET_RE = /^[a-z0-9._+-]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_ROOT_RE = /^[a-zA-Z]:[\\/]*$/;
const DOT_OR_SLASH_ONLY_RE = /^(?:[\\/]+|\.{1,2}[\\/]*)$/;
const FALLBACK_DISALLOWED_CHAR_RE = /[^a-zA-Z0-9._-]+/g;

/**
 * Normalizes a raw Git remote URL or `owner/repo` string into a sanitized repository slug
 * matching `[a-zA-Z0-9._/-]{1,128}`.
 *
 * - Strips URL credentials (`https://user:pass@host/...`), schemes (`https://`, `http://`,
 *   `ssh://`, `git://`), SCP-style prefixes (`git@host:`), query/fragment, and `.git` suffix.
 * - Rejects `..` path traversal, backslashes, `file://` local paths, control characters,
 *   and disallowed characters.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
function sanitizeRepoSlug(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }
  // Reject traversal or backslashes BEFORE URL normalization can collapse `..` segments.
  if (trimmed.includes('..') || trimmed.includes('\\')) {
    return null;
  }

  let candidate = trimmed;

  // Standard scheme URLs (https://, http://, ssh://, git://)
  const schemeMatch = candidate.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (!['http', 'https', 'ssh', 'git'].includes(scheme)) {
      return null;
    }
    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      return null;
    }
    candidate = parsed.pathname || '';
  } else {
    // SCP-like SSH syntax: `git@github.com:owner/repo.git` or `user@host.example.com:group/sub/repo.git`
    const scpMatch = candidate.match(/^[^\s@/:]+@[^\s/:]+:(.+)$/);
    if (scpMatch) {
      candidate = scpMatch[1];
    } else if (candidate.includes(':')) {
      // Reject non-SCP scheme/colon strings (e.g., `javascript:...`, `file:...`, `C:\...`)
      return null;
    }
  }

  // Strip any leftover query string or fragment on non-URL inputs
  candidate = candidate.split(/[?#]/, 1)[0].trim();

  // Strip leading/trailing slashes and `.git` suffix
  candidate = candidate.replace(/^\/+/, '').replace(/\/+$/, '');
  if (/\.git$/i.test(candidate)) {
    candidate = candidate.slice(0, -4).replace(/\/+$/, '');
  }

  if (!candidate || candidate.includes('..') || candidate.includes('\\') || CONTROL_CHAR_RE.test(candidate)) {
    return null;
  }

  const segments = candidate.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      return null;
    }
  }

  if (!REPO_SLUG_CHARSET_RE.test(candidate)) {
    return null;
  }

  const bounded = candidate.slice(0, 128).replace(/\/+$/, '');
  if (!bounded || bounded === '.' || bounded === '..') {
    return null;
  }
  return bounded;
}

/**
 * Extracts and sanitizes the `[remote "origin"]` URL from `.git/config` text.
 * Pure string parser — never spawns child processes.
 *
 * @param {unknown} gitConfigText
 * @returns {string | null}
 */
function parseGitConfigRemoteSlug(gitConfigText) {
  if (typeof gitConfigText !== 'string' || !gitConfigText.trim()) {
    return null;
  }

  const lines = gitConfigText.split(/\r?\n/);
  let inOriginRemote = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) {
      continue;
    }

    if (line.startsWith('[')) {
      const headerMatch = line.match(/^\[([^\]]+)\]/);
      if (!headerMatch) {
        inOriginRemote = false;
        continue;
      }
      const sectionSpec = headerMatch[1].trim();
      const remoteMatch = sectionSpec.match(/^remote\s+"([^"]+)"$/i);
      inOriginRemote = Boolean(remoteMatch && remoteMatch[1] === 'origin');
      continue;
    }

    if (!inOriginRemote) {
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const key = line.slice(0, eqIdx).trim().toLowerCase();
    if (key !== 'url') {
      continue;
    }

    let val = line.slice(eqIdx + 1).trim();
    // Strip inline INI comment outside quotes
    if (val.startsWith('"')) {
      const endQuote = val.indexOf('"', 1);
      val = endQuote > 0 ? val.slice(1, endQuote) : val.slice(1);
    } else {
      val = val.replace(/\s+[#;].*$/, '').trim();
    }
    return sanitizeRepoSlug(val);
  }

  return null;
}

/**
 * Sanitizes an optional project tag (`[a-zA-Z0-9._:-]{1,64}`).
 * @param {unknown} raw
 * @returns {string | null}
 */
function sanitizeProjectTag(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }
  if (!PROJECT_TAG_CHARSET_RE.test(trimmed)) {
    return null;
  }
  return trimmed.slice(0, 64) || null;
}

/**
 * Converts a sanitized project tag into a repository slug fallback by mapping `:` to `-`.
 * @param {unknown} projectTag
 * @returns {string | null}
 */
function fallbackRepoSlugFromProjectTag(projectTag) {
  if (typeof projectTag !== 'string' || !projectTag.trim()) {
    return null;
  }
  return sanitizeRepoSlug(projectTag.replace(/:/g, '-'));
}

function isNonWorkspaceRootOrDrive(raw) {
  return DOT_OR_SLASH_ONLY_RE.test(raw) || WINDOWS_DRIVE_ROOT_RE.test(raw);
}

function pathsEqual(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Sanitizes a single directory basename into a valid repository slug token.
 * Replaces whitespace runs with `-`, strips disallowed characters, collapses repeated
 * hyphens, trims outer hyphens, and delegates final validation to `sanitizeRepoSlug`.
 * @param {unknown} rawName
 * @returns {string | null}
 */
function sanitizeFallbackFolderName(rawName) {
  if (typeof rawName !== 'string') {
    return null;
  }
  const trimmed = rawName.trim();
  if (
    !trimmed ||
    CONTROL_CHAR_RE.test(trimmed) ||
    trimmed === '.' ||
    trimmed === '..' ||
    WINDOWS_DRIVE_ROOT_RE.test(trimmed)
  ) {
    return null;
  }
  const normalized = trimmed
    .replace(/\s+/g, '-')
    .replace(FALLBACK_DISALLOWED_CHAR_RE, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!normalized) {
    return null;
  }
  return sanitizeRepoSlug(normalized);
}

/**
 * Derives a fallback repository slug from a directory's basename, skipping empty paths,
 * filesystem roots, `.`, `..`, bare Windows drive roots, `/tmp`, `/private/tmp`,
 * `os.tmpdir()`, and the user's bare home directory (`os.homedir()`).
 * @param {unknown} dirPath
 * @returns {string | null}
 */
function fallbackRepoSlugFromDir(dirPath) {
  if (typeof dirPath !== 'string') {
    return null;
  }
  const trimmed = dirPath.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || isNonWorkspaceRootOrDrive(trimmed)) {
    return null;
  }

  let resolved;
  try {
    resolved = path.resolve(trimmed);
  } catch {
    return null;
  }
  if (!resolved || path.dirname(resolved) === resolved) {
    return null;
  }

  const slashNorm = trimmed.replace(/[\\/]+$/, '') || '/';
  if (slashNorm === '/tmp' || slashNorm === '/private/tmp') {
    return null;
  }

  const excludedDirs = ['/tmp', '/private/tmp'];
  try {
    const homeDir = os.homedir();
    if (homeDir && homeDir.trim()) {
      excludedDirs.push(homeDir.trim());
    }
  } catch {
    // Ignore if home directory cannot be resolved
  }
  try {
    const tmpDir = os.tmpdir();
    if (tmpDir && tmpDir.trim()) {
      excludedDirs.push(tmpDir.trim());
    }
  } catch {
    // Ignore if temp directory cannot be resolved
  }
  for (const excluded of excludedDirs) {
    if (pathsEqual(resolved, path.resolve(excluded))) {
      return null;
    }
  }

  return sanitizeFallbackFolderName(path.basename(resolved));
}

/**
 * Sanitizes an active editor language ID (`[a-z0-9._+-]{1,48}`).
 * @param {unknown} raw
 * @returns {string | null}
 */
function sanitizeLanguageId(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }
  if (!LANGUAGE_ID_CHARSET_RE.test(trimmed)) {
    return null;
  }
  return trimmed.slice(0, 48) || null;
}

/**
 * Detects client surface (`antigravity-ide` when `appName` includes `antigravity`, else `vscode`).
 * @param {unknown} appName
 * @returns {'antigravity-ide' | 'vscode'}
 */
function detectClientSurface(appName) {
  return String(appName || '').toLowerCase().includes('antigravity')
    ? 'antigravity-ide'
    : 'vscode';
}

function readBoundedTextFile(filePath, maxBytes, fsMod) {
  try {
    const stat = fsMod.statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) {
      return null;
    }
    return fsMod.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Resolves the `.git/config` path from a `.git` directory or a `.git` gitdir pointer file
 * (used by git worktrees and submodules).
 * @param {string} gitEntryPath
 * @param {typeof fs} fsMod
 * @returns {string | null}
 */
function resolveGitConfigPath(gitEntryPath, fsMod) {
  let stat;
  try {
    stat = fsMod.statSync(gitEntryPath);
  } catch {
    return null;
  }

  if (stat.isDirectory()) {
    return path.join(gitEntryPath, 'config');
  }

  if (stat.isFile() && stat.size <= MAX_PROJECT_FILE_BYTES) {
    const raw = readBoundedTextFile(gitEntryPath, MAX_PROJECT_FILE_BYTES, fsMod);
    if (!raw) return null;
    const match = raw.match(/^\s*gitdir:\s*(.+?)\s*$/im);
    if (!match || !match[1]) return null;
    const gitDir = path.resolve(path.dirname(gitEntryPath), match[1].trim());
    const directConfig = path.join(gitDir, 'config');
    if (readBoundedTextFile(directConfig, MAX_GIT_CONFIG_BYTES, fsMod) !== null) {
      return directConfig;
    }
    // Worktrees store shared config under commondir
    const commonDirRaw = readBoundedTextFile(
      path.join(gitDir, 'commondir'),
      MAX_PROJECT_FILE_BYTES,
      fsMod,
    );
    if (commonDirRaw && commonDirRaw.trim()) {
      const commonDir = path.resolve(gitDir, commonDirRaw.trim());
      return path.join(commonDir, 'config');
    }
  }

  return null;
}

/**
 * Walks upward from `startDir` using pure Node `fs` (zero child-process spawns) to locate
 * `.git/config` and extract the sanitized `[remote "origin"]` slug.
 *
 * @param {string} startDir
 * @param {{ fsModule?: typeof fs, maxDepth?: number }} [options={}]
 * @returns {{ repoSlug: string | null, gitRoot: string | null }}
 */
function findGitRepoSlugUpward(startDir, { fsModule = fs, maxDepth = MAX_WALK_DEPTH } = {}) {
  if (typeof startDir !== 'string' || !startDir.trim()) {
    return { repoSlug: null, gitRoot: null };
  }

  let cur;
  try {
    cur = path.resolve(startDir);
  } catch {
    return { repoSlug: null, gitRoot: null };
  }

  for (let depth = 0; depth < maxDepth; depth += 1) {
    const gitEntry = path.join(cur, '.git');
    const configPath = resolveGitConfigPath(gitEntry, fsModule);
    if (configPath) {
      const text = readBoundedTextFile(configPath, MAX_GIT_CONFIG_BYTES, fsModule);
      return {
        repoSlug: text ? parseGitConfigRemoteSlug(text) : null,
        gitRoot: cur,
      };
    }

    const parent = path.dirname(cur);
    if (!parent || parent === cur) {
      break;
    }
    cur = parent;
  }

  return { repoSlug: null, gitRoot: null };
}

/**
 * Walks upward from `startDir` (stopping at `stopDir` if provided) to read an optional
 * `.agy-project` file and return its sanitized project tag.
 *
 * @param {string} startDir
 * @param {{ stopDir?: string | null, fsModule?: typeof fs, maxDepth?: number }} [options={}]
 * @returns {string | null}
 */
function findProjectTagUpward(
  startDir,
  { stopDir = null, fsModule = fs, maxDepth = MAX_WALK_DEPTH } = {},
) {
  if (typeof startDir !== 'string' || !startDir.trim()) {
    return null;
  }

  let cur;
  try {
    cur = path.resolve(startDir);
  } catch {
    return null;
  }
  const resolvedStop = stopDir ? path.resolve(stopDir) : null;

  for (let depth = 0; depth < maxDepth; depth += 1) {
    const projectFile = path.join(cur, '.agy-project');
    const raw = readBoundedTextFile(projectFile, MAX_PROJECT_FILE_BYTES, fsModule);
    if (raw !== null) {
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) {
          continue;
        }
        const tag = sanitizeProjectTag(trimmed);
        if (tag) {
          return tag;
        }
        return null;
      }
      return null;
    }

    if (resolvedStop && cur === resolvedStop) {
      break;
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) {
      break;
    }
    cur = parent;
  }

  return null;
}

/**
 * Creates a workspace attribution resolver that computes sanitized `X-AGY-*` attribution
 * headers with a 30s filesystem cache for `.git/config` and `.agy-project` discovery.
 *
 * Can run with or without a live VS Code host (pass `vscodeApi` or injectable callbacks).
 *
 * @param {{
 *   vscodeApi?: any,
 *   getWorkspaceFolder?: () => string | null,
 *   getActiveLanguageId?: () => string | null,
 *   getConfig?: () => { sendWorkspaceAttribution?: boolean, projectTag?: string },
 *   getAppName?: () => string,
 *   sessionId?: string,
 *   cacheTtlMs?: number,
 *   nowFn?: () => number,
 *   fsModule?: typeof fs
 * }} [options={}]
 */
function createWorkspaceAttributionResolver(options = {}) {
  const vscodeApi = options.vscodeApi || null;
  const cacheTtlMs =
    typeof options.cacheTtlMs === 'number' && Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs >= 0
      ? options.cacheTtlMs
      : DEFAULT_CACHE_TTL_MS;
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
  const fsModule = options.fsModule || fs;

  const sessionId =
    typeof options.sessionId === 'string' && options.sessionId.trim()
      ? options.sessionId.trim()
      : `agy-vsix-${crypto.randomUUID()}`;

  /** @type {Map<string, { expiresAtMs: number, repoSlug: string | null, gitRoot: string | null, fileProjectTag: string | null }>} */
  const fsCache = new Map();

  function resolveConfig() {
    if (typeof options.getConfig === 'function') {
      const cfg = options.getConfig() || {};
      return {
        sendWorkspaceAttribution: cfg.sendWorkspaceAttribution !== false,
        projectTag: typeof cfg.projectTag === 'string' ? cfg.projectTag : '',
      };
    }
    if (vscodeApi && vscodeApi.workspace && typeof vscodeApi.workspace.getConfiguration === 'function') {
      const cfg = vscodeApi.workspace.getConfiguration('agyConnect');
      return {
        sendWorkspaceAttribution: cfg.get('sendWorkspaceAttribution', true) !== false,
        projectTag: String(cfg.get('projectTag', '') || ''),
      };
    }
    return {
      sendWorkspaceAttribution: true,
      projectTag: '',
    };
  }

  function resolveWorkspaceFolder() {
    if (typeof options.getWorkspaceFolder === 'function') {
      return options.getWorkspaceFolder() || null;
    }
    if (!vscodeApi || !vscodeApi.workspace) {
      return null;
    }
    const activeDocUri =
      vscodeApi.window &&
      vscodeApi.window.activeTextEditor &&
      vscodeApi.window.activeTextEditor.document &&
      vscodeApi.window.activeTextEditor.document.uri;
    if (activeDocUri && typeof vscodeApi.workspace.getWorkspaceFolder === 'function') {
      try {
        const folder = vscodeApi.workspace.getWorkspaceFolder(activeDocUri);
        if (folder && folder.uri && folder.uri.fsPath) {
          return folder.uri.fsPath;
        }
      } catch {
        // Fall back to first workspace folder
      }
    }
    const folders = vscodeApi.workspace.workspaceFolders;
    if (Array.isArray(folders) && folders.length > 0 && folders[0] && folders[0].uri) {
      return folders[0].uri.fsPath || null;
    }
    return null;
  }

  function resolveActiveLanguageId() {
    if (typeof options.getActiveLanguageId === 'function') {
      return sanitizeLanguageId(options.getActiveLanguageId());
    }
    const langId =
      vscodeApi &&
      vscodeApi.window &&
      vscodeApi.window.activeTextEditor &&
      vscodeApi.window.activeTextEditor.document &&
      vscodeApi.window.activeTextEditor.document.languageId;
    return sanitizeLanguageId(langId);
  }

  function resolveAppName() {
    if (typeof options.getAppName === 'function') {
      return options.getAppName();
    }
    return vscodeApi && vscodeApi.env ? vscodeApi.env.appName : '';
  }

  function readCachedWorkspaceFs(folderPath) {
    if (!folderPath || typeof folderPath !== 'string') {
      return { repoSlug: null, gitRoot: null, fileProjectTag: null };
    }
    const trimmed = folderPath.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || isNonWorkspaceRootOrDrive(trimmed)) {
      return { repoSlug: null, gitRoot: null, fileProjectTag: null };
    }
    const key = path.resolve(trimmed);
    const nowMs = nowFn();
    const cached = fsCache.get(key);
    if (cached && nowMs < cached.expiresAtMs) {
      return {
        repoSlug: cached.repoSlug,
        gitRoot: cached.gitRoot,
        fileProjectTag: cached.fileProjectTag,
      };
    }

    const { repoSlug, gitRoot } = findGitRepoSlugUpward(key, { fsModule });
    const fileProjectTag = findProjectTagUpward(key, {
      stopDir: gitRoot || key,
      fsModule,
    });

    if (fsCache.size > 32) {
      fsCache.clear();
    }
    fsCache.set(key, {
      expiresAtMs: nowMs + cacheTtlMs,
      repoSlug,
      gitRoot,
      fileProjectTag,
    });
    return { repoSlug, gitRoot, fileProjectTag };
  }

  function getAttribution() {
    const cfg = resolveConfig();
    const clientSurface = detectClientSurface(resolveAppName());

    if (!cfg.sendWorkspaceAttribution) {
      return {
        enabled: false,
        repoSlug: null,
        projectTag: null,
        workflow: 'interactive_ide',
        clientSurface,
        programmingLanguage: null,
        conversationId: sessionId,
      };
    }

    const workspaceFolder = resolveWorkspaceFolder();
    const {
      repoSlug: gitRepoSlug,
      gitRoot,
      fileProjectTag,
    } = readCachedWorkspaceFs(workspaceFolder);
    const configuredTag = sanitizeProjectTag(cfg.projectTag);
    const projectTag = configuredTag || fileProjectTag || null;
    const repoSlug =
      gitRepoSlug ||
      fallbackRepoSlugFromProjectTag(projectTag) ||
      fallbackRepoSlugFromDir(gitRoot || workspaceFolder) ||
      null;
    const programmingLanguage = resolveActiveLanguageId();

    return {
      enabled: true,
      repoSlug,
      projectTag,
      workflow: 'interactive_ide',
      clientSurface,
      programmingLanguage,
      conversationId: sessionId,
    };
  }

  function getHeaders() {
    const attr = getAttribution();
    if (!attr.enabled) {
      return {};
    }

    /** @type {Record<string, string>} */
    const headers = {
      'X-AGY-Workflow': attr.workflow,
      'X-AGY-Client-Surface': attr.clientSurface,
      'X-AGY-Conversation-Id': attr.conversationId,
    };
    if (attr.repoSlug) {
      headers['X-AGY-Repo'] = attr.repoSlug;
    }
    if (attr.projectTag) {
      headers['X-AGY-Project'] = attr.projectTag;
    }
    if (attr.programmingLanguage) {
      headers['X-AGY-Programming-Language'] = attr.programmingLanguage;
    }
    return headers;
  }

  function clearCache() {
    fsCache.clear();
  }

  return {
    sessionId,
    getAttribution,
    getHeaders,
    clearCache,
  };
}

module.exports = {
  DEFAULT_CACHE_TTL_MS,
  sanitizeRepoSlug,
  parseGitConfigRemoteSlug,
  sanitizeProjectTag,
  sanitizeLanguageId,
  detectClientSurface,
  findGitRepoSlugUpward,
  findProjectTagUpward,
  createWorkspaceAttributionResolver,
};
