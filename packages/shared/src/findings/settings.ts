import { countOf, type Finding } from './format.js';

/** "15 minutes", "1 hour" or "7 min 30 s" for a length given in seconds. */
export function describeDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total > 0 && total % 3600 === 0) return countOf(total / 3600, 'hour', 'hours');
  if (total % 60 === 0) return countOf(total / 60, 'minute', 'minutes');
  if (total < 60) return countOf(total, 'second', 'seconds');
  return `${Math.floor(total / 60)} min ${total % 60} s`;
}

/** Which chat channels receive alerts. */
export function describeChatAlerts(on: { slack: boolean; teams: boolean }): Finding {
  if (on.slack && on.teams) return '**Slack and Teams** get alerts';
  if (on.slack) return '**Slack** gets alerts, Teams is off';
  if (on.teams) return '**Teams** gets alerts, Slack is off';
  return 'Slack and Teams are off';
}

/** How many of the three ways to connect a laptop are open. */
export function describeConnections(on: { token: boolean; certificate: boolean; staticKey: boolean }): Finding {
  const open = [on.token, on.certificate, on.staticKey].filter(Boolean).length;
  if (open === 0) return '**No laptop can connect**: every way is off';
  if (open === 1 && on.token) return 'Laptops connect with **short-lived tokens only**';
  return `**${open} of 3** ways to connect are on`;
}

export function describeStaticKeys(allowed: boolean, active: number): Finding {
  if (allowed) return active > 0 ? `**${countOf(active, 'key', 'keys')}** in use, new ones allowed` : 'Allowed, none in use';
  return active > 0 ? `Off, **${countOf(active, 'key', 'keys')}** not yet revoked` : 'Off, none in use';
}

export function describeInstallChoices(on: number): Finding {
  return on === 0 ? '**No way to install** is on' : `People can choose from **${countOf(on, 'way', 'ways')}** to install`;
}

export function describeUsageSources(setUp: number, total: number): Finding {
  return `**${setUp} of ${total}** sources are set up`;
}

export function describeAlertRecipients(count: number, canSend: boolean | null): Finding {
  if (count === 0) return 'Nobody gets alert emails';
  if (canSend === false) return 'Nothing is sent yet';
  return `**${countOf(count, 'address gets', 'addresses get')}** alert emails`;
}

/**
 * The next day monthly budgets start again, as `YYYY-MM-DD`. `today` is the date in the organization's time zone.
 */
export function nextMonthlyReset(today: string, startDay: number): string {
  const [year, month, day] = today.split('-').map(Number);
  const start = Math.min(28, Math.max(1, Math.round(startDay) || 1));
  // `month` counts from 1 here and from 0 in `Date.UTC`, so the same number means the month after.
  return new Date(Date.UTC(year, day < start ? month - 1 : month, start)).toISOString().slice(0, 10);
}
