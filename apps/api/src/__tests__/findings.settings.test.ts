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
    expect(describeDuration(450)).toBe('7 min 30 s');
    expect(describeDuration(45)).toBe('45 seconds');
  });

  it('names the chat channels that get alerts', () => {
    expect(describeChatAlerts({ slack: false, teams: false })).toBe('Slack and Teams are off');
    expect(describeChatAlerts({ slack: true, teams: false })).toContain('Teams is off');
    expect(describeChatAlerts({ slack: false, teams: true })).toContain('Slack is off');
    expect(describeChatAlerts({ slack: true, teams: true })).toBe('**Slack and Teams** get alerts');
  });

  it('counts the ways to connect', () => {
    expect(describeConnections({ token: true, certificate: false, staticKey: false })).toContain('short-lived tokens only');
    expect(describeConnections({ token: true, certificate: false, staticKey: true })).toBe('**2 of 3** ways to connect are on');
    expect(describeConnections({ token: false, certificate: false, staticKey: false })).toContain('No laptop can connect');
  });

  it('says when keys are off but still active', () => {
    expect(describeStaticKeys(true, 0)).toBe('Allowed, none in use');
    expect(describeStaticKeys(true, 1)).toBe('**1 key** in use, new ones allowed');
    expect(describeStaticKeys(false, 0)).toBe('Off, none in use');
    expect(describeStaticKeys(false, 3)).toBe('Off, **3 keys** not yet revoked');
  });

  it('counts installers, sources and addresses', () => {
    expect(describeInstallChoices(0)).toContain('No way to install');
    expect(describeInstallChoices(1)).toContain('**1 way**');
    expect(describeUsageSources(1, 4)).toBe('**1 of 4** sources are set up');
    expect(describeAlertRecipients(0, true)).toBe('Nobody gets alert emails');
    expect(describeAlertRecipients(2, false)).toBe('Nothing is sent yet');
    expect(describeAlertRecipients(1, true)).toBe('**1 address gets** alert emails');
  });

  it('finds the next monthly reset, also around the start day and the new year', () => {
    expect(nextMonthlyReset('2026-12-23', 1)).toBe('2027-01-01');
    expect(nextMonthlyReset('2026-12-01', 1)).toBe('2027-01-01');
    expect(nextMonthlyReset('2026-12-14', 15)).toBe('2026-12-15');
    expect(nextMonthlyReset('2026-12-15', 15)).toBe('2027-01-15');
    expect(nextMonthlyReset('2026-02-10', 28)).toBe('2026-02-28');
  });
});
