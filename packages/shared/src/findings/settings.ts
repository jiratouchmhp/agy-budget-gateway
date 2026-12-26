import { countOf, type Finding } from './format.js';

/** "15 minutes", "1 hour", or "7m 30s" for a length given in seconds. */
export function describeDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total > 0 && total % 3600 === 0) return countOf(total / 3600, 'hour', 'hours');
  if (total % 60 === 0) return countOf(total / 60, 'minute', 'minutes');
  if (total < 60) return countOf(total, 'second', 'seconds');
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

/** Which chat channels receive alerts. */
export function describeChatAlerts(on: { slack: boolean; teams: boolean }): Finding {
  if (on.slack && on.teams) return '**Slack and Teams** alert webhooks are enabled.';
  if (on.slack) return '**Slack** alerts enabled; Teams disabled.';
  if (on.teams) return '**Teams** alerts enabled; Slack disabled.';
  return 'Slack and Teams alerts are disabled.';
}

/** How many of the three workstation authentication methods are enabled. */
export function describeConnections(on: { token: boolean; certificate: boolean; staticKey: boolean }): Finding {
  const open = [on.token, on.certificate, on.staticKey].filter(Boolean).length;
  if (open === 0) return '**All workstation auth methods are disabled** — clients cannot connect.';
  if (open === 1 && on.token) return 'Workstations authenticate with **short-lived tokens only**.';
  return `**${open} of 3** workstation authentication methods enabled.`;
}

export function describeStaticKeys(allowed: boolean, active: number): Finding {
  if (allowed) {
    return active > 0
      ? `**${countOf(active, 'static key', 'static keys')}** active; new key issuance enabled.`
      : 'Enabled; no static keys active.';
  }
  return active > 0
    ? `Disabled for new issuance; **${countOf(active, 'active key', 'active keys')}** still unrevoked.`
    : 'Disabled; no static keys active.';
}

export function describeInstallChoices(on: number): Finding {
  return on === 0
    ? '**No distribution channels** are enabled.'
    : `**${countOf(on, 'installation method', 'installation methods')}** enabled for users.`;
}

export function describeUsageSources(setUp: number, total: number): Finding {
  return `**${setUp} of ${total}** telemetry sources configured.`;
}

export function describeAlertRecipients(count: number, canSend: boolean | null): Finding {
  if (count === 0) return 'No alert email recipients configured.';
  if (canSend === false) return `**${countOf(count, 'recipient', 'recipients')}** configured, but email delivery is not ready.`;
  return `**${countOf(count, 'recipient', 'recipients')}** configured for alert emails.`;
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
