import { createElement, useCallback, useEffect, useState } from 'react';
import { EN_COPY, type PortalCopy } from './copy.en';
import { TH_COPY } from './copy.th';

export type { PortalCopy };

export type PortalLocale = 'en' | 'th';

export const LOCALE_STORAGE_KEY = 'agy.locale';
const LOCALE_CHANGE_EVENT = 'agy:locale-change';

function readStoredLocale(): PortalLocale {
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
  th: TH_COPY,
};

export function usePortalLocale(): {
  locale: PortalLocale;
  setLocale: (next: PortalLocale) => void;
  copy: PortalCopy;
} {
  const [locale, setLocaleState] = useState<PortalLocale>(() => readStoredLocale());

  const setLocale = useCallback((next: PortalLocale) => {
    setLocaleState(next);
    writeStoredLocale(next);
  }, []);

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
    copy: PORTAL_COPY[locale],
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
    const nextMonthUtc = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, startDay, 12, 0, 0),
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
  const label = PORTAL_COPY[locale].common.languageLabel;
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
