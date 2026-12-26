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
  return pct === null ? null : `**${pct}%** of provisioned users were active in the last 7 days.`;
}

export function describeActiveDays(days: readonly ActiveDay[]): Finding {
  const weekday = normalWeekday(days);
  const weekend = median(days.filter((d) => isWeekend(d.date)).map((d) => d.activeUsers));
  if (weekday === null || weekday < 5) return null;
  if (weekend === null) return `Typical weekday: **${weekday.toLocaleString('en-US')} active users**.`;
  return `Typical weekday: **${weekday.toLocaleString('en-US')} active users** (${Math.round(weekend).toLocaleString('en-US')} on weekends).`;
}

/** Needs at least ten active users to compute a meaningful top-10% share. */
export function describeConcentration(activeUsers: number, topTenthSpendPct: number): Finding {
  if (activeUsers < 10) return null;
  return `The **top 10% of users** account for **${Math.round(topTenthSpendPct)}%** of total spend.`;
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
      ? `**${waiting[0].name}** has no active usage yet.`
      : `**${waiting.length} of ${rows.length}** groups have no active usage yet.`;
  }
  if (used.length < 2) return null;
  const costs = used.map((r) => r.usdPerActiveUser);
  const times = Math.max(...costs) / Math.min(...costs);
  return times >= 1.5 ? `Spend per active user varies by **${times.toFixed(1).replace(/\.0$/, '')}×** across groups.` : null;
}

export function describeDepth(counts: { regular: number; occasional: number; notActive: number }): Finding {
  const total = counts.regular + counts.occasional + counts.notActive;
  if (total < 5) return null;
  const pct = wholePercent(counts.regular, total) ?? 0;
  return pct > 0 ? `**${pct}%** of users are regular users.` : 'No regular users yet.';
}

export function describeAdoptionOutcomes(completed: number, ended: number): Finding {
  const pct = wholePercent(completed, completed + ended);
  return pct === null || completed + ended < 5 ? null : `**${pct}%** of requests completed successfully.`;
}

export function describeToolCalls(calls: number, successPct: number): Finding {
  return calls > 0
    ? `**${calls.toLocaleString('en-US')}** tool ${calls === 1 ? 'call' : 'calls'} (${Math.round(successPct)}% success rate).`
    : null;
}

/** The tool that fails most often. A tool with fewer than 20 calls says too little. */
export function describeMostFailingTool(tools: readonly { toolName: string; invocations: number; errorRatePct: number }[]): Finding {
  const enough = tools.filter((t) => t.invocations >= 20 && t.errorRatePct >= 1);
  if (enough.length === 0) return null;
  const top = enough.reduce((a, b) => (b.errorRatePct > a.errorRatePct ? b : a));
  return `**${top.toolName}** has the highest failure rate at **${Math.round(top.errorRatePct)}%**.`;
}

export function describeMcpServers(servers: readonly { mcpServer: string; invocations: number; shareOfMcpPct: number }[]): Finding {
  if (servers.length === 0) return null;
  const top = servers.reduce((a, b) => (b.invocations > a.invocations ? b : a));
  return servers.length === 1
    ? `Only **${top.mcpServer}** is active.`
    : `**${top.mcpServer}** accounts for **${Math.round(top.shareOfMcpPct)}%** of MCP calls.`;
}

export function describeClients(clients: readonly { label: string; people: number }[]): Finding {
  if (clients.length === 0) return null;
  const top = clients.reduce((a, b) => (b.people > a.people ? b : a));
  return clients.length === 1
    ? `All active users (**${countOf(top.people, 'user', 'users')}**) use **${top.label}**.`
    : `**${top.label}** is the most used client (${countOf(top.people, 'active user', 'active users')}).`;
}
