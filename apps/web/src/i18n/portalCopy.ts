/// <reference types="vite/client" />
import { createElement, useCallback, useEffect, useState } from 'react';
import { EN_COPY, type PortalCopy } from './copy.en';

export type { PortalCopy };

export type PortalLocale = 'en' | 'th';

export const LOCALE_STORAGE_KEY = 'agy.locale';
export const LOCALE_CHANGE_EVENT = 'agy:locale-change';
const LANGUAGE_LABELS: Record<PortalLocale, string> = {
  en: EN_COPY.common.languageLabel,
  th: 'เลือกภาษา',
};

let cachedThCopy: PortalCopy | null = null;
let pendingThCopy: Promise<PortalCopy> | null = null;
const thCopyListeners = new Set<() => void>();

function notifyThaiCopyLoaded(): void {
  for (const listener of thCopyListeners) {
    try {
      listener();
    } catch {
      // Ignore listener errors.
    }
  }
}

/**
 * Dynamically imports the Thai copy bundle on demand so English-only initial loads do not download it.
 */
export function loadThaiCopy(): Promise<PortalCopy> {
  if (cachedThCopy) return Promise.resolve(cachedThCopy);
  if (!pendingThCopy) {
    pendingThCopy = import('./copy.th')
      .then((mod) => {
        cachedThCopy = mod.TH_COPY;
        notifyThaiCopyLoaded();
        return mod.TH_COPY;
      })
      .catch((err) => {
        pendingThCopy = null;
        throw err;
      });
  }
  return pendingThCopy;
}

/** Returns whether the Thai portal copy module is already loaded in memory. */
export function isThaiCopyLoaded(): boolean {
  return cachedThCopy !== null;
}

/** Clears the cached Thai copy bundle so unit tests can verify lazy loading behavior. */
export function resetThaiCopyCacheForTest(): void {
  cachedThCopy = null;
  pendingThCopy = null;
}

// In Vitest, preserve synchronous top-level `PORTAL_COPY.th` reads used by existing component tests.
// Vite replaces `import.meta.env.MODE` with `"production"` during builds so this branch is stripped.
if (import.meta.env?.MODE === 'test' && !import.meta.env?.PROD) {
  cachedThCopy = (await import('./copy.th')).TH_COPY;
}

export function readStoredLocale(): PortalLocale {
  if (typeof window === 'undefined') return 'en';
  try {
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === 'th' || saved === 'en') {
      return saved;
    }
    const navLang = (window.navigator.language || '').toLowerCase();
    if (navLang.startsWith('th')) return 'th';
  } catch {
    // Ignore restricted storage access
  }
  return 'en';
}

function writeStoredLocale(locale: PortalLocale): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    window.dispatchEvent(new CustomEvent<PortalLocale>(LOCALE_CHANGE_EVENT, { detail: locale }));
  } catch {
    // Ignore restricted storage access
  }
}

export const PORTAL_COPY: Record<PortalLocale, PortalCopy> = {
  en: EN_COPY,
  get th(): PortalCopy {
    return cachedThCopy ?? EN_COPY;
  },
};

export interface UsePortalLocaleOptions {
  /** Sync `document.documentElement.lang` when the active locale changes. Defaults to `true`. */
  syncDocumentLang?: boolean;
  /** Lazily load `copy.th` when the locale is Thai. Defaults to `syncDocumentLang`. */
  loadThai?: boolean;
}

export function usePortalLocale(options?: UsePortalLocaleOptions): {
  locale: PortalLocale;
  setLocale: (next: PortalLocale) => void;
  copy: PortalCopy;
} {
  const syncDocumentLang = options?.syncDocumentLang ?? true;
  const loadThai = options?.loadThai ?? syncDocumentLang;
  const [locale, setLocaleState] = useState<PortalLocale>(() => readStoredLocale());
  const [, setThVersion] = useState(0);

  const setLocale = useCallback((next: PortalLocale) => {
    setLocaleState(next);
    writeStoredLocale(next);
  }, []);

  useEffect(() => {
    if (!syncDocumentLang) return;
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.lang = locale;
    }
  }, [locale, syncDocumentLang]);

  useEffect(() => {
    if (!loadThai || locale !== 'th' || cachedThCopy) return;
    let active = true;
    const onLoaded = () => {
      if (active) setThVersion((v) => v + 1);
    };
    thCopyListeners.add(onLoaded);
    void loadThaiCopy()
      .then(onLoaded)
      .catch(() => {
        // Keep English fallback if the Thai chunk cannot be fetched.
      });
    return () => {
      active = false;
      thCopyListeners.delete(onLoaded);
    };
  }, [locale, loadThai]);

  useEffect(() => {
    const onCustomEvent = (evt: Event) => {
      const detail = (evt as CustomEvent<PortalLocale>).detail;
      if (detail === 'en' || detail === 'th') {
        setLocaleState(detail);
      }
    };
    const onStorage = (evt: StorageEvent) => {
      if (evt.key === LOCALE_STORAGE_KEY && (evt.newValue === 'en' || evt.newValue === 'th')) {
        setLocaleState(evt.newValue);
      }
    };
    window.addEventListener(LOCALE_CHANGE_EVENT, onCustomEvent);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(LOCALE_CHANGE_EVENT, onCustomEvent);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return {
    locale,
    setLocale,
    copy: loadThai && locale === 'th' ? (cachedThCopy ?? EN_COPY) : EN_COPY,
  };
}

/**
 * The day on which monthly budgets start again: the next billing start day in `timeZone`, which is
 * the 1st unless an admin chose another day. Reads `Jan 1` in English or `1 ม.ค.` in Thai.
 */
export function formatNextMonthlyResetDate(
  timeZone: string | null | undefined,
  locale: PortalLocale,
  billingCycleStartDay = 1,
): { dateLabel: string; timeZone: string } {
  const safeTz = (timeZone && timeZone.trim()) || 'UTC';
  const startDay = Math.min(28, Math.max(1, Math.round(billingCycleStartDay || 1)));
  try {
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: safeTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const y = Number(parts.find((p) => p.type === 'year')?.value ?? now.getUTCFullYear());
    const m = Number(parts.find((p) => p.type === 'month')?.value ?? now.getUTCMonth() + 1);
    const d = Number(parts.find((p) => p.type === 'day')?.value ?? now.getUTCDate());
    const isBeforeStartDay = d < startDay;
    const nextMonthUtc = new Date(
      Date.UTC(y, isBeforeStartDay ? m - 1 : m, startDay, 12, 0, 0),
    );
    const dateLabel = new Intl.DateTimeFormat(locale === 'th' ? 'th-TH' : 'en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(nextMonthUtc);
    return { dateLabel, timeZone: safeTz };
  } catch {
    const now = new Date();
    const isBeforeStartDay = now.getUTCDate() < startDay;
    const nextMonthUtc = new Date(
      Date.UTC(
        now.getUTCFullYear(),
        isBeforeStartDay ? now.getUTCMonth() : now.getUTCMonth() + 1,
        startDay,
        12,
        0,
        0,
      ),
    );
    const dateLabel = new Intl.DateTimeFormat(locale === 'th' ? 'th-TH' : 'en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(nextMonthUtc);
    return { dateLabel, timeZone: 'UTC' };
  }
}

/** Fills the `{names}` in a text. */
export function fill(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (all, name: string) => (name in values ? String(values[name]) : all));
}

export interface PortalLocaleToggleProps {
  locale: PortalLocale;
  onChange: (next: PortalLocale) => void;
  className?: string;
}

/**
 * Compact `EN | ไทย` segmented toggle built without JSX so this module stays pure `.ts`.
 */
export function PortalLocaleToggle({
  locale,
  onChange,
  className = '',
}: PortalLocaleToggleProps) {
  const label = LANGUAGE_LABELS[locale];
  const activeCls =
    'inline-grid min-h-10 min-w-10 place-items-center rounded px-2.5 py-1 text-caption font-semibold sm:min-h-0 sm:min-w-0 bg-card text-ink shadow-[var(--shadow-ledger)] transition-colors';
  const idleCls =
    'inline-grid min-h-10 min-w-10 place-items-center rounded px-2.5 py-1 text-caption font-medium text-mid sm:min-h-0 sm:min-w-0 hover:text-ink transition-colors';

  return createElement(
    'div',
    {
      role: 'group',
      'aria-label': label,
      'data-testid': 'portal-locale-toggle',
      className: `inline-flex items-center rounded-lg border border-line bg-well p-0.5 ${className}`.trim(),
    },
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'locale-btn-en',
        'aria-pressed': locale === 'en',
        onClick: () => onChange('en'),
        className: locale === 'en' ? activeCls : idleCls,
      },
      'EN',
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'locale-btn-th',
        'aria-pressed': locale === 'th',
        onClick: () => onChange('th'),
        className: locale === 'th' ? activeCls : idleCls,
      },
      'ไทย',
    ),
  );
}
