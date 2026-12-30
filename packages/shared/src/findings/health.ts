import type { ComponentHealthCheck, GatewaySloSummary } from '../types.js';
import type { OutcomeSeries } from '../series.js';
import { countOf, type Finding } from './format.js';

export type HealthTone = 'good' | 'warn' | 'bad' | 'blue';

export interface HealthAnswer {
  tone: HealthTone;
  title: string;
  /** The service the answer is about, so the page can offer its next step. */
  about: ComponentHealthCheck['id'] | 'credentials' | 'requests' | null;
  detail: string;
}

type Status = ComponentHealthCheck['status'];
type Check = Pick<ComponentHealthCheck, 'id' | 'status' | 'detail' | 'workedLast24h' | 'missingRole'>;

/** Without a gateway this is a local setup for trying things out. */
export function isLocalSetup(checks: ReadonlyArray<Pick<Check, 'id' | 'status'>>): boolean {
  return checks.some((c) => c.id === 'gateway' && c.status === 'unconfigured');
}

/**
 * The status to show for a service. A local setup has no hourly job, so checks that never ran are
 * not set up there. On a real installation the same thing is a fault.
 */
export function shownStatus(check: Pick<Check, 'id' | 'status' | 'detail'>, isLocal: boolean): Status {
  const neverRan = check.id === 'scheduled_checks' && check.status === 'degraded' && /never run/i.test(check.detail);
  return isLocal && neverRan ? 'unconfigured' : check.status;
}

/** A share of requests that worked, without rounding a failure away: 99.99% never reads as 100%. */
export function workedPercent(total: number, failed: number): string {
  if (total <= 0) return '—';
  if (failed <= 0) return '100%';
  const pct = (100 * (total - failed)) / total;
  return `${Math.min(99.99, pct).toFixed(pct < 90 ? 0 : pct < 99 ? 1 : 2)}%`;
}

const FAILED_WARN_SHARE = 0.02;

export interface HealthUsageRowGap {
  today: number;
  last7Days: number;
  status: 'ok' | 'degraded' | 'unknown';
}

/** The one-line answer at the top of System health. Real faults first, then missing rights, then how it goes. */
export function describeHealth(input: {
  checks: readonly Check[];
  labelOf: (id: ComponentHealthCheck['id']) => string;
  /** The server's words about a check, made readable. */
  detailOf: (check: Check) => string;
  expiredKeys: number;
  requests: number;
  failed: number;
  usageRowGap?: HealthUsageRowGap | null;
}): HealthAnswer {
  const isLocal = isLocalSetup(input.checks);
  const having = (status: Status) => input.checks.filter((c) => shownStatus(c, isLocal) === status);
  const names = (checks: readonly Check[]) => {
    const list = checks.map((c) => input.labelOf(c.id));
    if (list.length === 1) return list[0];
    return list.length === 2 ? list.join(' and ') : `${list.length} services`;
  };
  const plural = (checks: readonly Check[]) => checks.length > 1 || input.labelOf(checks[0].id).endsWith('s');

  const down = having('down');
  if (down.length > 0) {
    return { tone: 'bad', about: down[0].id, title: `${names(down)} ${plural(down) ? 'are' : 'is'} not responding`, detail: input.detailOf(down[0]) };
  }
  if (input.expiredKeys > 0) {
    return {
      tone: 'bad',
      about: 'credentials',
      title: `${countOf(input.expiredKeys, 'provider key has', 'provider keys have')} expired`,
      detail: 'Models using an expired key will fail until the key is replaced.',
    };
  }
  // The console cannot read the status, and the gateway shows a problem as well.
  const unprotected = having('needs_access').filter((c) => c.workedLast24h === false);
  const degraded = [...having('degraded'), ...unprotected];
  if (degraded.length > 0) {
    const first = degraded[0];
    return {
      tone: 'warn',
      about: first.id,
      title: `${names(degraded)} ${plural(degraded) ? 'need' : 'needs'} attention`,
      detail: unprotected.includes(first)
        ? 'Some prompts were not inspected in the last 24 hours, and the console lacks permission to check the cause.'
        : input.detailOf(first),
    };
  }
  if (input.requests > 0 && input.failed > 0 && input.failed / input.requests >= FAILED_WARN_SHARE) {
    return {
      tone: 'warn',
      about: 'requests',
      title: `${input.failed.toLocaleString('en-US')} of ${countOf(input.requests, 'request', 'requests')} failed`,
      detail: 'All services are currently responding. See the 24-hour timeline below for failure windows.',
    };
  }
  if (input.usageRowGap?.status === 'degraded' && input.usageRowGap.last7Days > 0) {
    const dropped7d = input.usageRowGap.last7Days;
    const droppedToday = input.usageRowGap.today;
    const todayNote = droppedToday > 0 ? ` (${droppedToday.toLocaleString('en-US')} today)` : '';
    return {
      tone: 'warn',
      about: null,
      title: 'Usage recording needs attention',
      detail: `${countOf(dropped7d, 'usage row could', 'usage rows could')} not be saved to BigQuery in the last 7 days${todayNote}. Review the usage recording gap below to restore missing rows.`,
    };
  }

  const blind = having('needs_access');
  const flowing = input.requests > 0;
  if (blind.length > 0) {
    const first = blind[0];
    const label = input.labelOf(first.id);
    const why = first.missingRole ? 'a required permission is missing' : 'authentication failed';
    return {
      tone: 'good',
      about: first.id,
      title: `${flowing ? 'Traffic is healthy' : 'Core services are healthy'} — ${countOf(blind.length, 'health check needs', 'health checks need')} access`,
      detail:
        first.workedLast24h === true
          ? `${label} processed traffic normally, but the console cannot read its status because ${why}.`
          : `The console cannot read ${label.toLowerCase()} status because ${why}. This does not indicate a service outage.`,
    };
  }
  const unset =
    having('unconfigured').filter((c) => c.id === 'alert_delivery').length > 0 && !isLocal
      ? ' Alert email delivery is not configured.'
      : '';
  if (!flowing) {
    return {
      tone: isLocal ? 'blue' : 'good',
      about: null,
      title: isLocal ? 'Local simulation mode' : 'All services healthy',
      detail: `${isLocal ? 'Running without a live gateway; requests are simulated locally. ' : ''}No requests recorded in the last 24 hours.${unset}`,
    };
  }
  return {
    tone: 'good',
    about: null,
    title: `Healthy — ${workedPercent(input.requests, input.failed)} request success rate`,
    detail: `${isLocal ? 'Running without a live gateway; requests are simulated locally.' : 'All configured services are operational.'}${unset}`,
  };
}

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

/** What happened to the requests, in one sentence. The donut shows the same numbers. */
export function describeHealthResults(o: Pick<OutcomeSeries, 'answered' | 'cheaper' | 'stopped' | 'protected' | 'failed' | 'other'>): Finding {
  const failed = sum(o.failed);
  const total = failed + sum(o.answered) + sum(o.cheaper) + sum(o.stopped) + sum(o.protected) + sum(o.other);
  if (total === 0) return null;
  const all = total.toLocaleString('en-US');
  if (failed > 0) return `**${failed.toLocaleString('en-US')} of ${all}** requests failed.`;
  const stopped = sum(o.stopped) + sum(o.protected);
  if (stopped > 0) return `0 failures; **${stopped.toLocaleString('en-US')} of ${all}** requests were blocked by policy or budget limits.`;
  return total === 1 ? '1 request succeeded (0 failures).' : `All ${all} requests succeeded (0 failures).`;
}

/** When requests failed, or when traffic peaked. `labels` are the hours, such as "14:00". */
export function describeFailureHours(labels: readonly string[], totals: readonly number[], failed: readonly number[]): Finding {
  const total = sum(totals);
  if (total === 0) return null;
  const bad = sum(failed);
  const hours = failed.filter((v) => v > 0).length;
  if (bad > 0) {
    return hours === 1
      ? `**${countOf(bad, 'failure', 'failures')}** recorded during the ${labels[failed.findIndex((v) => v > 0)]} hour.`
      : `**${countOf(bad, 'failure', 'failures')}** across ${countOf(hours, 'hour', 'hours')}.`;
  }
  return `Peak traffic at **${labels[totals.indexOf(Math.max(...totals))]}**.`;
}

/** The parts of a normal request, in milliseconds. Null when the gateway did not measure its own checks. */
export function splitRequestTime(
  slo: Pick<GatewaySloSummary, 'avgBudgetCheckMs' | 'avgModelArmorMs' | 'p50LatencyMs'>,
): { budgetMs: number; protectionMs: number; modelMs: number } | null {
  if (slo.p50LatencyMs === null || (slo.avgBudgetCheckMs === null && slo.avgModelArmorMs === null)) return null;
  const budgetMs = slo.avgBudgetCheckMs ?? 0;
  const protectionMs = slo.avgModelArmorMs ?? 0;
  const modelMs = slo.p50LatencyMs - budgetMs - protectionMs;
  return modelMs > 0 ? { budgetMs, protectionMs, modelMs } : null;
}

/** "16 ms", "2.0 s". */
export function formatMs(ms: number): string {
  return ms < 999.5 ? `${ms > 0 ? Math.max(1, Math.round(ms)) : 0} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export function describeRequestTime(parts: ReturnType<typeof splitRequestTime>): Finding {
  if (!parts) return null;
  return `Gateway checks add **${formatMs(parts.budgetMs + parts.protectionMs)}**; model latency accounts for the remainder.`;
}

export function describeServices(statuses: readonly Status[]): Finding {
  if (statuses.length === 0) return null;
  const count = (s: Status) => statuses.filter((x) => x === s).length;
  const parts = [
    [count('healthy'), 'operational'],
    [count('down'), 'unresponsive'],
    [count('degraded'), 'degraded'],
    [count('needs_access'), 'missing access'],
    [count('unconfigured'), 'not configured'],
  ]
    .filter(([n]) => (n as number) > 0)
    .map(([n, text]) => `${n} ${text}`);
  return parts.length === 0 ? null : `${parts.join(', ')}.`;
}
