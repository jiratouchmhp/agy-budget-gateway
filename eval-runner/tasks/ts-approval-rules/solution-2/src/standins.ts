import type { BudgetEvent, Data, Request, StandIn } from './types.ts';

export const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export interface ResolvedDecider {
  /** The person who decides at the given instant. */
  decider: string;
  /** Stand-in entries traversed to reach `decider` (empty when `decider` is the approver). */
  entries: StandIn[];
}

export function isValidDay(day: string): boolean {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const [y, m, d] = day.split('-').map(Number);
  const date = new Date(0);
  date.setUTCFullYear(y, m - 1, d);
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

export function startOfDayMs(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`);
}

export function addOneDayMs(day: string): number {
  return startOfDayMs(day) + ONE_DAY_MS;
}

export function spentAt(events: BudgetEvent[], standInId: number, atMs: number): number {
  let total = 0;
  for (const event of events) {
    if (event.standInId === standInId && Date.parse(event.at) <= atMs) {
      total += event.delta;
    }
  }
  return total;
}

function isEntryActiveAt(
  entry: StandIn,
  amount: number,
  atMs: number,
  budgetEvents: BudgetEvent[],
): boolean {
  const start = Math.max(Date.parse(entry.createdAt), startOfDayMs(entry.from));
  const end = Math.min(
    addOneDayMs(entry.to),
    entry.cancelledAt !== undefined ? Date.parse(entry.cancelledAt) : Infinity,
  );
  if (atMs < start || atMs >= end) return false;
  if (entry.upTo !== undefined && amount > entry.upTo) return false;
  if (entry.budget !== undefined && spentAt(budgetEvents, entry.id, atMs) + amount > entry.budget) {
    return false;
  }
  return true;
}

function findCountingEntry(
  data: Data,
  personId: string,
  amount: number,
  atMs: number,
): StandIn | undefined {
  const standIns = data.standIns ?? [];
  const budgetEvents = data.budgetEvents ?? [];
  let chosen: StandIn | undefined;
  for (const entry of standIns) {
    if (entry.person !== personId) continue;
    if (!isEntryActiveAt(entry, amount, atMs, budgetEvents)) continue;
    if (!chosen || entry.id > chosen.id) chosen = entry;
  }
  return chosen;
}

export function hasApproved(request: Request, personId: string): boolean {
  return request.decisions.some((d) => !d.void && d.verdict === 'approved' && d.by === personId);
}

export function resolveDecider(data: Data, request: Request, atMs: number): ResolvedDecider {
  const approver = request.waitingFor!;
  const visited = new Set<string>([approver]);
  const entries: StandIn[] = [];
  let current = approver;

  while (true) {
    const entry = findCountingEntry(data, current, request.amount, atMs);
    if (!entry || entry.standIn === null) break;
    if (visited.has(entry.standIn)) {
      return { decider: approver, entries: [] };
    }
    visited.add(entry.standIn);
    entries.push(entry);
    current = entry.standIn;
  }

  if (current === request.requester || hasApproved(request, current)) {
    return { decider: approver, entries: [] };
  }

  return { decider: current, entries };
}

export function chargeBudget(
  data: Data,
  requestId: number,
  amount: number,
  entries: StandIn[],
  at: string,
): void {
  const budgeted = entries.filter((entry) => entry.budget !== undefined);
  if (budgeted.length === 0) return;
  data.budgetEvents ??= [];
  for (const entry of budgeted) {
    data.budgetEvents.push({ requestId, standInId: entry.id, delta: amount, at });
  }
}

export function refundBudget(data: Data, requestId: number, at: string): void {
  const events = data.budgetEvents;
  if (!events) return;
  const netByStandIn = new Map<number, number>();
  for (const event of events) {
    if (event.requestId !== requestId) continue;
    netByStandIn.set(event.standInId, (netByStandIn.get(event.standInId) ?? 0) + event.delta);
  }
  for (const [standInId, net] of netByStandIn) {
    if (net > 0) {
      events.push({ requestId, standInId, delta: -net, at });
    }
  }
}
