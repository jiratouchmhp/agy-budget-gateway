import { describe, expect, it } from 'vitest';
import {
  describeAlertRecipients,
  describeChatAlerts,
  describeConnections,
  describeDuration,
  describeInstallChoices,
  describeStaticKeys,
  describeUsageSources,
  nextMonthlyReset,
} from '@agy/shared';

describe('settings findings', () => {
  it('writes a length of time in the largest unit that fits', () => {
    expect(describeDuration(900)).toBe('15 minutes');
    expect(describeDuration(3600)).toBe('1 hour');
    expect(describeDuration(60)).toBe('1 minute');
    expect(describeDuration(450)).toBe('7m 30s');
    expect(describeDuration(45)).toBe('45 seconds');
  });

  it('names the chat channels that get alerts', () => {
    expect(describeChatAlerts({ slack: false, teams: false })).toBe('Slack and Teams alerts are disabled.');
    expect(describeChatAlerts({ slack: true, teams: false })).toBe('**Slack** alerts enabled; Teams disabled.');
    expect(describeChatAlerts({ slack: false, teams: true })).toBe('**Teams** alerts enabled; Slack disabled.');
    expect(describeChatAlerts({ slack: true, teams: true })).toBe('**Slack and Teams** alert webhooks are enabled.');
  });

  it('counts workstation authentication methods', () => {
    expect(describeConnections({ token: true, certificate: false, staticKey: false })).toBe(
      'Workstations authenticate with **short-lived tokens only**.',
    );
    expect(describeConnections({ token: true, certificate: false, staticKey: true })).toBe(
      '**2 of 3** workstation authentication methods enabled.',
    );
    expect(describeConnections({ token: false, certificate: false, staticKey: false })).toBe(
      '**All workstation auth methods are disabled** — clients cannot connect.',
    );
  });

  it('says when static keys are disabled but still active', () => {
    expect(describeStaticKeys(true, 0)).toBe('Enabled; no static keys active.');
    expect(describeStaticKeys(true, 1)).toBe('**1 static key** active; new key issuance enabled.');
    expect(describeStaticKeys(false, 0)).toBe('Disabled; no static keys active.');
    expect(describeStaticKeys(false, 3)).toBe('Disabled for new issuance; **3 active keys** still unrevoked.');
  });

  it('counts installers, sources and recipients', () => {
    expect(describeInstallChoices(0)).toBe('**No distribution channels** are enabled.');
    expect(describeInstallChoices(1)).toBe('**1 installation method** enabled for users.');
    expect(describeUsageSources(1, 4)).toBe('**1 of 4** telemetry sources configured.');
    expect(describeAlertRecipients(0, true)).toBe('No alert email recipients configured.');
    expect(describeAlertRecipients(2, false)).toBe('**2 recipients** configured, but email delivery is not ready.');
    expect(describeAlertRecipients(1, true)).toBe('**1 recipient** configured for alert emails.');
  });

  it('finds the next monthly reset, also around the start day and the new year', () => {
    expect(nextMonthlyReset('2026-12-23', 1)).toBe('2027-01-01');
    expect(nextMonthlyReset('2026-12-01', 1)).toBe('2027-01-01');
    expect(nextMonthlyReset('2026-12-14', 15)).toBe('2026-12-15');
    expect(nextMonthlyReset('2026-12-15', 15)).toBe('2027-01-15');
    expect(nextMonthlyReset('2026-02-10', 28)).toBe('2026-02-28');
  });
});
