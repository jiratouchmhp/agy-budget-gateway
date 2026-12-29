const MAX_VIRTUAL_PATH_LENGTH = 240;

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

const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|(^|\/)(test_[^/]*|conftest)\.py$|_test\.py$|\.(test|spec)\.[cm]?[jt]sx?$/i;
const DOC_PATH = /(^|\/)docs?\/|\.(md|mdx|rst|adoc|txt)$|(^|\/)(readme|changelog|license)[^/]*$|\.(example|sample|template|dist)$/i;

export const isTestPath = (file: string): boolean => TEST_PATH.test(file);

/** Documents, and settings files that only show what to fill in, such as `.env.example`. */
export const isDocPath = (file: string): boolean => DOC_PATH.test(file);
