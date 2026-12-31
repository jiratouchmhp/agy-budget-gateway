/**
 * Canonical brand constants and title formatting shared across the control plane,
 * web console, and supporting tooling.
 */

/** Leading segment of the two-tone platform wordmark. */
export const BRAND_PRIMARY = 'AI Enterprise';

/** Trailing segment of the two-tone platform wordmark. */
export const BRAND_SECONDARY = 'Gateway';

/** Canonical display name of the platform. */
export const BRAND_NAME = 'AI Enterprise Gateway';

/** Full display name of the platform for headers, reports, and metadata. */
export const BRAND_LONG_NAME = 'AI Enterprise Gateway';

/** Canonical display name of the companion IDE extension. */
export const EXTENSION_DISPLAY_NAME = 'AI Enterprise Gateway';

/** Formats a page title as `<label> · AI Enterprise Gateway`, avoiding duplicate brand names. */
export function formatPageTitle(label?: string | null): string {
  const trimmed = label?.trim();
  if (!trimmed) return BRAND_NAME;
  return trimmed.includes(BRAND_NAME) ? trimmed : `${trimmed} · ${BRAND_NAME}`;
}
