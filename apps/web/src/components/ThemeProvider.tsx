import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';

export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

const STORAGE_KEY = 'agy.theme';
const MEDIA_QUERY = '(prefers-color-scheme: dark)';

function isThemePreference(value: string | null): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system';
}

function readSavedPreference(): ThemePreference {
  if (typeof window === 'undefined') return 'light';
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return isThemePreference(raw) ? raw : 'light';
  } catch {
    return 'light';
  }
}

function persistPreference(preference: ThemePreference): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, preference);
  } catch {
    // Ignore storage quota or private-browsing errors.
  }
}

function getSystemTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'light';
  }
  return window.matchMedia(MEDIA_QUERY).matches ? 'dark' : 'light';
}

function resolveTheme(preference: ThemePreference): ResolvedTheme {
  return preference === 'system' ? getSystemTheme() : preference;
}

function applyThemeToDocument(resolved: ResolvedTheme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.classList.toggle('dark', resolved === 'dark');
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved;
}

/**
 * Synchronously reads persisted theme preference (`light` | `dark` | `system`)
 * and applies `.dark` on `<html>` before React's first paint (CSP-safe, no inline script).
 */
export function initializeSavedTheme(): ResolvedTheme {
  const pref = readSavedPreference();
  const resolved = resolveTheme(pref);
  applyThemeToDocument(resolved);
  return resolved;
}

export interface ThemeContextValue {
  preference: ThemePreference;
  resolvedTheme: ResolvedTheme;
  setPreference: (next: ThemePreference) => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  preference: 'light',
  resolvedTheme: 'light',
  setPreference: (next: ThemePreference) => {
    persistPreference(next);
    applyThemeToDocument(resolveTheme(next));
  },
});

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [preference, setPreferenceState] = useState<ThemePreference>(() => readSavedPreference());
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(() => getSystemTheme());

  const resolvedTheme: ResolvedTheme = preference === 'system' ? systemTheme : preference;

  useEffect(() => {
    applyThemeToDocument(resolvedTheme);
  }, [resolvedTheme]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(MEDIA_QUERY);
    const onChange = (event: MediaQueryListEvent) => {
      setSystemTheme(event.matches ? 'dark' : 'light');
    };
    setSystemTheme(media.matches ? 'dark' : 'light');
    media.addEventListener('change', onChange);
    return () => {
      media.removeEventListener('change', onChange);
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY) {
        setPreferenceState(isThemePreference(event.newValue) ? event.newValue : 'light');
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    persistPreference(next);
    applyThemeToDocument(resolveTheme(next));
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({ preference, resolvedTheme, setPreference }),
    [preference, resolvedTheme, setPreference],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}

interface ThemeOption {
  value: ThemePreference;
  label: string;
  ariaLabel: string;
  Icon: React.ComponentType<{
    className?: string;
    strokeWidth?: number;
    'aria-hidden'?: boolean;
  }>;
}

const THEME_OPTIONS: ThemeOption[] = [
  { value: 'light', label: 'Light', ariaLabel: 'Switch to light theme', Icon: Sun },
  { value: 'dark', label: 'Dark', ariaLabel: 'Switch to dark theme', Icon: Moon },
  { value: 'system', label: 'System', ariaLabel: 'Use system theme', Icon: Monitor },
];

const THEME_OPTIONS_TH: ThemeOption[] = [
  { value: 'light', label: 'สว่าง', ariaLabel: 'เปลี่ยนเป็นธีมสว่าง', Icon: Sun },
  { value: 'dark', label: 'มืด', ariaLabel: 'เปลี่ยนเป็นธีมมืด', Icon: Moon },
  { value: 'system', label: 'ตามระบบ', ariaLabel: 'ใช้ธีมตามระบบ', Icon: Monitor },
];

export interface ThemeSegmentedToggleProps {
  className?: string;
  showLabels?: boolean;
  size?: 'sm' | 'md';
  locale?: 'en' | 'th';
}

/**
 * Preline CMS / Admin 3-way segmented theme toggle (`Light` | `Dark` | `System`).
 */
export function ThemeSegmentedToggle({
  className = '',
  showLabels = false,
  size = 'sm',
  locale = 'en',
}: ThemeSegmentedToggleProps) {
  const { preference, setPreference } = useTheme();
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const options = locale === 'th' ? THEME_OPTIONS_TH : THEME_OPTIONS;

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      const nextIdx = (idx + 1) % options.length;
      setPreference(options[nextIdx].value);
      buttonRefs.current[nextIdx]?.focus();
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      const prevIdx = (idx - 1 + options.length) % options.length;
      setPreference(options[prevIdx].value);
      buttonRefs.current[prevIdx]?.focus();
    }
  };

  const buttonPadding =
    size === 'md'
      ? showLabels
        ? 'px-2.5 py-1.5 text-small'
        : 'h-8 w-8'
      : showLabels
        ? 'px-2 py-1 text-caption'
        : 'size-9 sm:size-7';

  return (
    <div
      role="radiogroup"
      aria-label={locale === 'th' ? 'ธีมสี' : 'Color theme'}
      className={`inline-flex items-center rounded-lg border border-line bg-well p-0.5 ${className}`}
    >
      {options.map((option, idx) => {
        const active = preference === option.value;
        const Icon = option.Icon;
        return (
          <button
            key={option.value}
            ref={(el) => {
              buttonRefs.current[idx] = el;
            }}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={option.ariaLabel}
            title={option.label}
            onClick={() => setPreference(option.value)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={`inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${buttonPadding} ${
              active
                ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                : 'text-muted hover:text-ink'
            }`}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} aria-hidden={true} />
            {showLabels ? <span>{option.label}</span> : null}
          </button>
        );
      })}
    </div>
  );
}
