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

/** The one-line answer at the top of System health. Real faults first, then missing rights, then how it goes. */
export function describeHealth(input: {
  checks: readonly Check[];
  labelOf: (id: ComponentHealthCheck['id']) => string;
  /** The server's words about a check, made readable. */
  detailOf: (check: Check) => string;
  expiredKeys: number;
  requests: number;
  failed: number;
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
      detail: 'Models that use an expired key do not work until it is replaced.',
    };
  }
  // The console may not read the status, and the gateway shows a problem as well.
  const unprotected = having('needs_access').filter((c) => c.workedLast24h === false);
  const degraded = [...having('degraded'), ...unprotected];
  if (degraded.length > 0) {
    const first = degraded[0];
    return {
      tone: 'warn',
      about: first.id,
      title: `${names(degraded)} ${plural(degraded) ? 'need' : 'needs'} attention`,
      detail: unprotected.includes(first) ? 'Some prompts were not checked in the last 24 hours, and the console may not read why.' : input.detailOf(first),
    };
  }
  if (input.requests > 0 && input.failed > 0 && input.failed / input.requests >= FAILED_WARN_SHARE) {
    return {
      tone: 'warn',
      about: 'requests',
      title: `${countOf(input.failed, 'request', 'requests')} of ${input.requests.toLocaleString('en-US')} failed`,
      detail: 'All services respond now. The last 24 hours below show when it happened.',
    };
  }

  const blind = having('needs_access');
  const flowing = input.requests > 0;
  if (blind.length > 0) {
    const first = blind[0];
    const label = input.labelOf(first.id);
    const why = first.missingRole ? 'because one permission is missing' : 'because it could not sign in';
    return {
      tone: 'good',
      about: first.id,
      title: `${flowing ? 'Requests are flowing' : 'Everything else responds'}. ${blind.length === 1 ? 'One check needs' : `${blind.length} checks need`} access.`,
      detail:
        first.workedLast24h === true
          ? `${label} is working. The console just cannot read its status, ${why}.`
          : `The console cannot read the status of ${label.toLowerCase()}, ${why}. It does not mean that it is off.`,
    };
  }
  const unset = having('unconfigured').filter((c) => c.id === 'alert_delivery').length > 0 && !isLocal ? ' Alert email is not set up.' : '';
  if (!flowing) {
    return {
      tone: isLocal ? 'blue' : 'good',
      about: null,
      title: isLocal ? 'Ready to try out' : 'Everything responds',
      detail: `${isLocal ? 'This setup runs without a gateway, so requests are simulated. ' : ''}No requests in the last 24 hours.${unset}`,
    };
  }
  return {
    tone: 'good',
    about: null,
    title: `Healthy: ${workedPercent(input.requests, input.failed)} of requests worked`,
    detail: `${isLocal ? 'This setup runs without a gateway, so requests are simulated.' : 'Every service that is set up responds.'}${unset}`,
  };
}

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

/** What happened to the requests, in one sentence. The donut shows the same numbers. */
export function describeHealthResults(o: Pick<OutcomeSeries, 'answered' | 'cheaper' | 'stopped' | 'protected' | 'failed' | 'other'>): Finding {
  const failed = sum(o.failed);
  const total = failed + sum(o.answered) + sum(o.cheaper) + sum(o.stopped) + sum(o.protected) + sum(o.other);
  if (total === 0) return null;
  const all = total.toLocaleString('en-US');
  if (failed > 0) return `**${failed.toLocaleString('en-US')} failed** out of ${all}.`;
  const stopped = sum(o.stopped) + sum(o.protected);
  if (stopped > 0) return `None failed. **${stopped.toLocaleString('en-US')}** of ${all} stopped by a rule.`;
  return total === 1 ? 'The only request worked.' : `None of the ${all} failed.`;
}

/** When requests failed, or when it was busy. `labels` are the hours, such as "14:00". */
export function describeFailureHours(labels: readonly string[], totals: readonly number[], failed: readonly number[]): Finding {
  const total = sum(totals);
  if (total === 0) return null;
  const bad = sum(failed);
  const hours = failed.filter((v) => v > 0).length;
  if (bad > 0) {
    return hours === 1
      ? `**${countOf(bad, 'failure', 'failures')}**, at ${labels[failed.findIndex((v) => v > 0)]}.`
      : `**${countOf(bad, 'failure', 'failures')}**, in ${hours} different hours.`;
  }
  return `Busiest at **${labels[totals.indexOf(Math.max(...totals))]}**.`;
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
  return `Our checks add **${formatMs(parts.budgetMs + parts.protectionMs)}**. The model takes the rest.`;
}

export function describeServices(statuses: readonly Status[]): Finding {
  if (statuses.length === 0) return null;
  const count = (s: Status) => statuses.filter((x) => x === s).length;
  const parts = [
    [count('healthy'), 'working'],
    [count('down'), 'not responding'],
    [count('degraded'), count('degraded') === 1 ? 'needs attention' : 'need attention'],
    [count('needs_access'), count('needs_access') === 1 ? 'needs access' : 'need access'],
    [count('unconfigured'), 'not set up'],
  ]
    .filter(([n]) => (n as number) > 0)
    .map(([n, text]) => `${n} ${text}`);
  return parts.length === 0 ? null : `${parts.join(', ')}.`;
}
