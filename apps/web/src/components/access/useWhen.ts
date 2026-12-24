import { useMemo } from 'react';
import { useSession } from '../../session';
import { formatRelativeTime } from '../../utils/format';
import { formatHumanDate, formatHumanDateTime } from '../finops/finopsFormat';

/** Dates and times as people read them, in the organization's time zone. */
export function useWhen() {
  const { tree } = useSession();
  const zone = tree?.organizations[0]?.policy?.resetTimezone || 'UTC';
  return useMemo(
    () => ({
      /** With the year when it is not this one. */
      day: (iso: string | null | undefined) => {
        const year = iso?.slice(0, 4);
        return `${formatHumanDate(iso, zone)}${year && year !== String(new Date().getFullYear()) ? ` ${year}` : ''}`;
      },
      time: (iso: string | null | undefined) => formatHumanDateTime(iso, zone),
      /** Only the hour, when it was today. */
      clock: (iso: string) => {
        const text = formatHumanDateTime(iso, zone);
        const today = formatHumanDateTime(new Date().toISOString(), zone).split(',')[0];
        return text.startsWith(`${today},`) ? text.slice(today.length + 2) : text;
      },
      ago: formatRelativeTime,
    }),
    [zone],
  );
}
