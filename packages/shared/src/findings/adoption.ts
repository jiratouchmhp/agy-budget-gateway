import { countOf, wholePercent, type Finding } from './format.js';

const isWeekend = (dateKey: string): boolean => {
  const day = new Date(`${dateKey}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
};

/** Which days of a chart are Saturdays and Sundays. */
export function weekendIndexes(days: readonly string[]): number[] {
  return days.flatMap((d, i) => (isWeekend(d) ? [i] : []));
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface ActiveDay {
  date: string;
  activeUsers: number;
}

/** The middle number of active people on weekdays, or null when most of them were quiet. Leave today out, because it is not over yet. */
export function normalWeekday(days: readonly ActiveDay[]): number | null {
  const value = median(days.filter((d) => !isWeekend(d.date)).map((d) => d.activeUsers));
  return value ? Math.round(value) : null;
}

export function describeSpread(activeUsers: number, people: number): Finding {
  const pct = wholePercent(activeUsers, people);
  return pct === null ? null : `**${pct}%** used it in the last 7 days.`;
}

export function describeActiveDays(days: readonly ActiveDay[]): Finding {
  const weekday = normalWeekday(days);
  const weekend = median(days.filter((d) => isWeekend(d.date)).map((d) => d.activeUsers));
  if (weekday === null || weekday < 5) return null;
  if (weekend === null) return `About **${weekday.toLocaleString('en-US')} people** on a normal weekday.`;
  return `About **${weekday.toLocaleString('en-US')} people** on a weekday and ${Math.round(weekend).toLocaleString('en-US')} at the weekend.`;
}

/** Needs at least ten people, because one in ten of fewer is nobody. */
export function describeConcentration(activeUsers: number, topTenthSpendPct: number): Finding {
  if (activeUsers < 10) return null;
  return `**1 in 10 people** makes **${Math.round(topTenthSpendPct)}%** of it.`;
}

export interface ScopeAdoption {
  name: string;
  activeUsers: number;
  people: number;
  usdPerActiveUser: number;
}

export function describeScopes(rows: readonly ScopeAdoption[]): Finding {
  const used = rows.filter((r) => r.activeUsers > 0 && r.usdPerActiveUser > 0);
  const waiting = rows.filter((r) => r.people > 0 && r.activeUsers === 0);
  if (waiting.length > 0 && waiting.length < rows.length) {
    return waiting.length === 1
      ? `**${waiting[0].name}** has not started yet.`
      : `**${waiting.length} of ${rows.length}** have not started yet.`;
  }
  if (used.length < 2) return null;
  const costs = used.map((r) => r.usdPerActiveUser);
  const times = Math.max(...costs) / Math.min(...costs);
  return times >= 1.5 ? `Spend per person differs by **${times.toFixed(1).replace(/\.0$/, '')} times**.` : null;
}

export function describeDepth(counts: { regular: number; occasional: number; notActive: number }): Finding {
  const total = counts.regular + counts.occasional + counts.notActive;
  if (total < 5) return null;
  const pct = wholePercent(counts.regular, total) ?? 0;
  return pct > 0 ? `**${pct}%** use it a lot.` : 'Nobody uses it a lot yet.';
}

export function describeAdoptionOutcomes(completed: number, ended: number): Finding {
  const pct = wholePercent(completed, completed + ended);
  return pct === null || completed + ended < 5 ? null : `**${pct}%** of requests got an answer.`;
}

export function describeToolCalls(calls: number, successPct: number): Finding {
  return calls > 0
    ? `**${calls.toLocaleString('en-US')}** tool ${calls === 1 ? 'call' : 'calls'}, ${Math.round(successPct)}% succeeded.`
    : null;
}

/** The tool that fails most often. A tool with fewer than 20 calls says too little. */
export function describeMostFailingTool(tools: readonly { toolName: string; invocations: number; errorRatePct: number }[]): Finding {
  const enough = tools.filter((t) => t.invocations >= 20 && t.errorRatePct >= 1);
  if (enough.length === 0) return null;
  const top = enough.reduce((a, b) => (b.errorRatePct > a.errorRatePct ? b : a));
  return `**${top.toolName}** fails most often, at ${Math.round(top.errorRatePct)}%.`;
}

export function describeMcpServers(servers: readonly { mcpServer: string; invocations: number; shareOfMcpPct: number }[]): Finding {
  if (servers.length === 0) return null;
  const top = servers.reduce((a, b) => (b.invocations > a.invocations ? b : a));
  return servers.length === 1
    ? `Only **${top.mcpServer}** is in use.`
    : `**${top.mcpServer}** takes ${Math.round(top.shareOfMcpPct)}% of the calls.`;
}

export function describeClients(clients: readonly { label: string; people: number }[]): Finding {
  if (clients.length === 0) return null;
  const top = clients.reduce((a, b) => (b.people > a.people ? b : a));
  return `**${top.label}** has the most people: ${countOf(top.people, 'person', 'people')}.`;
}
