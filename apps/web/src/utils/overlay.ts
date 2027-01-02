/**
 * Shared overlay utilities: ref-counted body scroll locking, keyboard Tab focus trapping,
 * and platform-aware shortcut labels.
 */

export const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

let activeScrollLocks = 0;
let previousBodyOverflow = '';

/**
 * Locks `document.body` vertical scrolling while a drawer or modal is open.
 * Nested callers share a reference count so closing an inner overlay preserves the lock.
 */
export function lockBodyScroll(): () => void {
  if (typeof document === 'undefined' || !document.body || !document.body.style) {
    return () => {};
  }
  if (activeScrollLocks === 0) {
    previousBodyOverflow = document.body.style.overflow ?? '';
    document.body.style.overflow = 'hidden';
  }
  activeScrollLocks += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeScrollLocks = Math.max(0, activeScrollLocks - 1);
    if (activeScrollLocks === 0 && typeof document !== 'undefined' && document.body?.style) {
      document.body.style.overflow = previousBodyOverflow;
      previousBodyOverflow = '';
    }
  };
}

/** Returns the active overlay scroll-lock reference count (for diagnostics and tests). */
export function getBodyScrollLockCount(): number {
  return activeScrollLocks;
}

/** Collects visible, keyboard-focusable descendants inside `container`. */
export function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.offsetParent === null) return false;
    if (typeof el.hasAttribute === 'function' && el.hasAttribute('hidden')) return false;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') {
      return false;
    }
    return true;
  });
}

/**
 * Keeps `Tab` and `Shift+Tab` cycling across all focusable elements inside `container`.
 * Safe when the container holds zero or one focusable element, or when focus starts on the container itself.
 */
export function trapFocusTab(
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'preventDefault'>,
  container: HTMLElement | null,
): void {
  if (event.key !== 'Tab' || !container) return;
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    container.focus?.();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active =
    typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
  const activeInside =
    active !== null &&
    (active === container ||
      focusables.includes(active) ||
      (typeof container.contains === 'function' && container.contains(active)));

  if (!activeInside) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus?.();
    return;
  }
  if (event.shiftKey && (active === first || active === container)) {
    event.preventDefault();
    last.focus?.();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus?.();
  }
}

/** Detects Apple desktop/mobile platforms that use the Command modifier key. */
export function isMacPlatform(
  nav: { platform?: string; userAgent?: string; userAgentData?: { platform?: string } } | undefined =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & { userAgentData?: { platform?: string } })
      : undefined,
): boolean {
  if (!nav) return false;
  const platform = nav.userAgentData?.platform || nav.platform || nav.userAgent || '';
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** Returns `Cmd+K` (`⌘K` on Apple devices) or `Ctrl+K` on Windows, Linux, and other platforms. */
export function getSearchShortcutLabel(
  nav?: { platform?: string; userAgent?: string; userAgentData?: { platform?: string } },
): string {
  return isMacPlatform(nav) ? '⌘K' : 'Ctrl+K';
}
