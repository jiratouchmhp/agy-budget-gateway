import type { BudgetEvent, Request, StandIn } from './types.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whether this person has said yes to the request as it is now. */
export function hasApproved(request: Request, person: string): boolean {
  return request.decisions.some((d) => d.by === person && d.verdict === 'approved' && !d.void);
}

function createdMs(entry: StandIn): number {
  return entry.createdAt === undefined ? -Infinity : Date.parse(entry.createdAt);
}

function spentMap(events: BudgetEvent[], atMs: number): Map<number, number> {
  const spent = new Map<number, number>();
  for (const event of events) {
    if (Date.parse(event.at) <= atMs) {
      spent.set(event.entryId, (spent.get(event.entryId) ?? 0) + event.delta);
    }
  }
  return spent;
}

/** Who has to decide on a waiting request at `atMs`, and the budgeted entries along the chain used. */
export function resolveChain(
  request: Request,
  standIns: StandIn[],
  events: BudgetEvent[],
  atMs: number,
): { decider: string; via: number[] } {
  const approver = request.waitingFor!;
  const today = new Date(atMs).toISOString().slice(0, 10);
  const spent = spentMap(events, atMs);
  const counts = (s: StandIn) => {
    if (createdMs(s) > atMs) return false;
    if (s.cancelledAt !== undefined && Date.parse(s.cancelledAt) <= atMs) return false;
    if (s.from > today || today > s.to) return false;
    if (s.upTo !== undefined && request.amount > s.upTo) return false;
    if (s.budget !== undefined && (spent.get(s.id) ?? 0) + request.amount > s.budget) return false;
    return true;
  };
  const seen = new Set([approver]);
  const via: number[] = [];
  let person = approver;
  for (;;) {
    const entry = standIns
      .filter((s) => s.person === person && counts(s))
      .reduce<StandIn | undefined>((best, s) => (!best || s.from >= best.from ? s : best), undefined);
    if (!entry || entry.standIn === null) break;
    if (entry.budget !== undefined) via.push(entry.id);
    person = entry.standIn;
    if (seen.has(person)) return { decider: approver, via: [] };
    seen.add(person);
  }
  if (person === approver || person === request.requester || hasApproved(request, person)) {
    return { decider: approver, via: [] };
  }
  return { decider: person, via };
}

/** The current decider of a waiting request and when they began holding it without a break (epoch ms). */
export function holderAt(
  request: Request,
  standIns: StandIn[],
  events: BudgetEvent[],
  nowMs: number,
): { to: string; since: number } {
  const start = Date.parse(request.waitingSince);
  const cuts = new Set<number>([start]);
  for (const entry of standIns) {
    const created = createdMs(entry);
    const fromMs = Date.parse(`${entry.from}T00:00:00.000Z`);
    const toEndMs = Date.parse(`${entry.to}T00:00:00.000Z`) + DAY_MS;
    const cancelMs = entry.cancelledAt === undefined ? Infinity : Date.parse(entry.cancelledAt);
    const activeFrom = Math.max(created, fromMs);
    const activeEnd = Math.min(toEndMs, cancelMs);
    if (activeFrom >= activeEnd) continue;
    if (activeFrom > start && activeFrom <= nowMs) cuts.add(activeFrom);
    if (activeEnd > start && activeEnd <= nowMs) cuts.add(activeEnd);
  }
  for (const event of events) {
    const t = Date.parse(event.at);
    if (t > start && t <= nowMs) cuts.add(t);
  }
  const times = [...cuts].sort((a, b) => a - b);
  const to = resolveChain(request, standIns, events, nowMs).decider;
  let since = times.at(-1)!;
  for (let i = times.length - 1; i >= 0; i -= 1) {
    if (resolveChain(request, standIns, events, times[i]).decider !== to) break;
    since = times[i];
  }
  return { to, since };
}

/** Whether the text is a day such as `2026-03-09` that exists in the calendar. */
export function isDay(text: string): boolean {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const time = Date.parse(`${text}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === text;
}
