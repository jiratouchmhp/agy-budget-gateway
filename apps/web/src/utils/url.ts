/**
 * Shared URL validation helpers for same-origin redirects and server-supplied external links.
 */

// eslint-disable-next-line no-control-regex
const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** Standard `rel` attribute for external links opened outside the console. */
export const EXTERNAL_LINK_REL = 'noopener noreferrer';

/**
 * Returns true when `value` is a strictly same-origin relative path (e.g. `/budgets?month=2027-01`).
 * Rejects protocol-relative URLs (`//`), backslashes (`\`), and ASCII control characters.
 */
export function isSafeRelativePath(value: string | null | undefined): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//')) return false;
  if (trimmed.includes('\\') || ASCII_CONTROL_RE.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed, 'https://same-origin.invalid');
    return parsed.origin === 'https://same-origin.invalid';
  } catch {
    return false;
  }
}

export interface SafeHttpUrlOptions {
  /** Allow plaintext `http://` links. Defaults to `false` (HTTPS only). */
  allowHttp?: boolean;
}

/**
 * Validates and normalizes an external HTTP(S) URL. Returns `null` for empty strings,
 * control characters, backslashes, relative paths, or disallowed schemes such as `javascript:` and `data:`.
 */
export function safeHttpUrl(
  value: string | null | undefined,
  options?: SafeHttpUrlOptions,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\\') || ASCII_CONTROL_RE.test(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    const allowed =
      parsed.protocol === 'https:' || (options?.allowHttp === true && parsed.protocol === 'http:');
    return allowed ? parsed.toString() : null;
  } catch {
    return null;
  }
}
