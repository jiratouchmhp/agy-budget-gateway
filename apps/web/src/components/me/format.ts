import type { PortalLocale } from '../../i18n/portalCopy';
import { formatMoney, formatPercentWhole } from '../viz';

/** Writes amounts, percentages and dates of My usage in the chosen language and the organization's time zone. */
export interface MyFormat {
  locale: PortalLocale;
  /** "$4.20", "under $0.01". */
  money: (usd: number) => string;
  percent: (value: number) => string;
  /** "22 Dec" for a day such as 2026-12-22. */
  day: (dateKey: string) => string;
  /** "22 Dec, 10:28". */
  time: (iso: string | null | undefined) => string;
  /** "3 hours ago". */
  ago: (iso: string | null | undefined) => string;
}

const STEPS: Array<[unit: Intl.RelativeTimeFormatUnit, seconds: number]> = [
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
];

export function makeMyFormat(locale: PortalLocale, timeZone: string): MyFormat {
  const language = locale === 'th' ? 'th-TH' : 'en-GB';
  const dayFormat = new Intl.DateTimeFormat(language, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const under = (text: string) => (locale === 'th' ? text.replace(/^under /, 'ไม่ถึง ') : text);
  const timeOptions = { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false } as const;
  let timeFormat: Intl.DateTimeFormat;
  try {
    timeFormat = new Intl.DateTimeFormat(language, { ...timeOptions, timeZone });
  } catch {
    timeFormat = new Intl.DateTimeFormat(language, { ...timeOptions, timeZone: 'UTC' });
  }
  const relative = new Intl.RelativeTimeFormat(language, { numeric: 'auto' });
  const parse = (iso: string | null | undefined) => {
    const date = iso ? new Date(iso) : null;
    return date && !Number.isNaN(date.getTime()) ? date : null;
  };
  return {
    locale,
    money: (usd) => under(formatMoney(usd)),
    percent: (value) => under(formatPercentWhole(value)),
    day: (dateKey) => {
      const date = parse(`${dateKey.slice(0, 10)}T12:00:00Z`);
      return date ? dayFormat.format(date) : dateKey;
    },
    time: (iso) => {
      const date = parse(iso);
      return date ? timeFormat.format(date) : '—';
    },
    ago: (iso) => {
      const date = parse(iso);
      if (!date) return '—';
      const seconds = Math.min(0, (date.getTime() - Date.now()) / 1000);
      const step = STEPS.find(([, size]) => -seconds >= size);
      return step ? relative.format(Math.round(seconds / step[1]), step[0]) : relative.format(0, 'minute');
    },
  };
}
