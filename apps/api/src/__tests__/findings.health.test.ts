import { describe, expect, it } from 'vitest';
import {
  describeFailureHours,
  describeHealth,
  describeHealthResults,
  describeRequestTime,
  describeServices,
  formatMs,
  splitRequestTime,
  workedPercent,
  type ComponentHealthCheck,
} from '@agy/shared';

type Id = ComponentHealthCheck['id'];
const check = (id: Id, status: ComponentHealthCheck['status'] = 'healthy', extra: Partial<ComponentHealthCheck> = {}): ComponentHealthCheck => ({
  id, label: id, status, latencyMs: 5, detail: `${id} detail`, ...extra,
});
const NAMES: Partial<Record<Id, string>> = { postgres: 'Database', gateway: 'Gateway', model_armor: 'Prompt protection', scheduled_checks: 'Scheduled checks', cloud_trace: 'Traces' };
const ask = (checks: ComponentHealthCheck[], more: Partial<Parameters<typeof describeHealth>[0]> = {}) =>
  describeHealth({ checks, labelOf: (id) => NAMES[id] ?? id, detailOf: (c) => c.detail, expiredKeys: 0, requests: 100, failed: 0, ...more });

const LIVE = [check('postgres'), check('gateway')];
const LOCAL = [check('postgres'), check('gateway', 'unconfigured')];

describe('the answer at the top of System health', () => {
  it('puts what is down before everything else', () => {
    const a = ask([check('postgres'), check('gateway', 'down'), check('cloud_trace', 'degraded')], { expiredKeys: 1 });
    expect(a).toMatchObject({ tone: 'bad', about: 'gateway', title: 'Gateway is not responding' });
    expect(ask([check('postgres', 'down'), check('gateway', 'down')]).title).toBe('Database and Gateway are not responding');
  });
  it('then expired keys, then what needs attention', () => {
    expect(ask([...LIVE, check('cloud_trace', 'degraded')], { expiredKeys: 2 }).title).toBe('2 provider keys have expired');
    expect(ask([...LIVE, check('cloud_trace', 'degraded')])).toMatchObject({ tone: 'warn', title: 'Traces need attention', detail: 'cloud_trace detail' });
  });
  it('does not call a missing permission a fault', () => {
    const armor = check('model_armor', 'needs_access', { workedLast24h: true, missingRole: { role: 'roles/modelarmor.viewer', name: 'Model Armor Viewer' } });
    const a = ask([...LIVE, armor]);
    expect(a).toMatchObject({ tone: 'good', about: 'model_armor', title: 'Traffic is healthy — 1 health check needs access' });
    expect(a.detail).toBe('Prompt protection processed traffic normally, but the console cannot read its status because a required permission is missing.');
    const unknown = ask([...LIVE, { ...armor, workedLast24h: null }], { requests: 0 });
    expect(unknown.tone).toBe('good');
    expect(unknown.detail).toContain('does not indicate a service outage');
    expect(unknown.detail).not.toContain('processed traffic normally');
  });
  it('warns when the gateway shows a problem as well', () => {
    expect(ask([...LIVE, check('model_armor', 'needs_access', { workedLast24h: false })])).toMatchObject({ tone: 'warn', title: 'Prompt protection needs attention' });
  });
  it('treats "not configured" as normal', () => {
    const a = ask([...LIVE, check('alert_delivery', 'unconfigured')]);
    expect(a.tone).toBe('good');
    expect(a.detail).toContain('Alert email delivery is not configured.');
  });
  it('is calm about a local setup, where the hourly job does not exist', () => {
    const never = check('scheduled_checks', 'degraded', { detail: 'The scheduled checks have never run, so nobody is told.' });
    expect(ask([...LOCAL, never], { requests: 0 })).toMatchObject({ tone: 'blue', title: 'Local simulation mode' });
    expect(ask([...LOCAL, never])).toMatchObject({ tone: 'good', title: 'Healthy — 100% request success rate' });
    expect(ask([...LIVE, never])).toMatchObject({ tone: 'warn', title: 'Scheduled checks need attention' });
    expect(ask([...LOCAL, check('scheduled_checks', 'degraded', { detail: 'Last run failed.' })]).tone).toBe('warn');
  });
  it('warns when many requests failed, not when a few did', () => {
    expect(ask(LIVE, { requests: 666, failed: 5 })).toMatchObject({ tone: 'good', title: 'Healthy — 99.25% request success rate' });
    expect(ask(LIVE, { requests: 100, failed: 10 })).toMatchObject({ tone: 'warn', title: '10 of 100 requests failed' });
  });
});

describe('numbers of System health', () => {
  it('never rounds a failure away', () => {
    expect(workedPercent(1_000_000, 1)).toBe('99.99%');
    expect(workedPercent(10, 0)).toBe('100%');
    expect(workedPercent(0, 0)).toBe('—');
  });
  it('describes results and hours', () => {
    const none = { answered: [4], cheaper: [0], stopped: [2], protected: [0], failed: [0], other: [1] };
    expect(describeHealthResults(none)).toBe('0 failures; **2 of 7** requests were blocked by policy or budget limits.');
    expect(describeHealthResults({ ...none, failed: [5] })).toBe('**5 of 12** requests failed.');
    expect(describeFailureHours(['09:00', '10:00'], [3, 9], [0, 0])).toBe('Peak traffic at **10:00**.');
    expect(describeFailureHours(['09:00', '10:00'], [3, 9], [1, 1])).toBe('**2 failures** across 2 hours.');
    expect(describeFailureHours(['09:00'], [0], [0])).toBeNull();
  });
  it('splits the time of a request only when it was measured', () => {
    const parts = splitRequestTime({ avgBudgetCheckMs: 16, avgModelArmorMs: 254, p50LatencyMs: 1988 });
    expect(parts).toEqual({ budgetMs: 16, protectionMs: 254, modelMs: 1718 });
    expect(describeRequestTime(parts)).toBe('Gateway checks add **270 ms**; model latency accounts for the remainder.');
    expect(splitRequestTime({ avgBudgetCheckMs: null, avgModelArmorMs: null, p50LatencyMs: 1988 })).toBeNull();
    expect(splitRequestTime({ avgBudgetCheckMs: 16, avgModelArmorMs: null, p50LatencyMs: null })).toBeNull();
    expect(describeRequestTime(null)).toBeNull();
  });
  it('writes times and counts of services', () => {
    expect([0, 0.4, 16.4, 999.6, 1988, 10150].map(formatMs)).toEqual(['0 ms', '1 ms', '16 ms', '1.0 s', '2.0 s', '10.2 s']);
    expect(describeServices(['healthy', 'healthy', 'needs_access', 'unconfigured'])).toBe('2 operational, 1 missing access, 1 not configured.');
  });
});
