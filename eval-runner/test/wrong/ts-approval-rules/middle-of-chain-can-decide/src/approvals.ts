import { Refused } from './errors.ts';
import { hasApproved, isDay, resolveChain } from './standIns.ts';
import type { Store } from './store.ts';
import { monthlyTotals } from './totals.ts';
import type { Data, Decision, People, Person, Request, StandIn, StandInInput, Verdict } from './types.ts';

export interface ApprovalOptions {
  store: Store;
  people: People;
  clock?: () => Date;
}

export function createApprovals({ store, people, clock = () => new Date() }: ApprovalOptions) {
  const now = () => clock().toISOString();

  function person(id: string): Person {
    const found = people(id);
    if (!found) throw new Refused(`We do not know ${id}`);
    return found;
  }

  function find(data: Data, id: number): Request {
    const request = data.requests.find((r) => r.id === id);
    if (!request) throw new Refused(`There is no request ${id}`);
    return request;
  }

  function findWaiting(data: Data, id: number): Request {
    const request = find(data, id);
    if (request.status !== 'waiting') throw new Refused(`Request ${id} is closed`);
    return request;
  }

  function checkAmount(amount: number): void {
    if (!Number.isSafeInteger(amount) || amount < 1) throw new Refused('An amount is a whole number, 1 or more');
  }

  function close(request: Request, status: Verdict): void {
    request.status = status;
    request.waitingFor = null;
  }

  function standInUsed(requests: Request[], approver: string, month: string): number {
    let total = 0;
    for (const request of requests) {
      if (request.status !== 'approved') continue;
      const last = request.decisions.at(-1)!;
      if (!last.at.startsWith(month)) continue;
      const forApprover = last.for ?? last.by;
      if (forApprover === approver && last.by !== forApprover) total += request.amount;
    }
    return total;
  }

  function canClose(data: Data, request: Request, approver: string, signer: string, at: string): boolean {
    const { manager, limit } = person(approver);
    if (manager === null) return true;
    const month = at.slice(0, 7);
    const used = monthlyTotals(data.requests, month).get(approver) ?? 0;
    if (used + request.amount > limit) return false;
    if (signer !== approver) {
      const half = Math.floor(limit / 2);
      if (standInUsed(data.requests, approver, month) + request.amount > half) return false;
    }
    const approved = request.decisions.filter((d) => !d.void && d.verdict === 'approved');
    if (approved.length >= 2 && new Set(approved.map((d) => d.by)).size < 2) return false;
    return true;
  }

  /**
   * Goes on after a yes: closes the request, or passes it up. An approver who has already said yes
   * as a stand-in is not asked again, so it can go up more than one step.
   */
  function goOn(data: Data, request: Request, by: string, at: string): void {
    let signer = by;
    for (;;) {
      const approver = request.waitingFor!;
      if (canClose(data, request, approver, signer, at)) return close(request, 'approved');
      const next = person(approver).manager!;
      request.waitingFor = next;
      request.waitingSince = at;
      if (!hasApproved(request, next)) return;
      request.decisions.push({ by: next, for: next, verdict: 'approved', at, counted: true });
      signer = next;
    }
  }

  function submit(requester: string, amount: number, title: string): Request {
    checkAmount(amount);
    const { manager } = person(requester);
    if (manager === null) throw new Refused(`Nobody decides on requests of ${requester}`);
    const data = store.load();
    const request: Request = {
      id: data.nextId,
      title,
      requester,
      amount,
      status: 'waiting',
      waitingFor: manager,
      waitingSince: now(),
      decisions: [],
    };
    data.nextId += 1;
    data.requests.push(request);
    store.save(data);
    return request;
  }

  function decide(id: number, by: string, verdict: Verdict): Request {
    const data = store.load();
    const request = findWaiting(data, id);
    const at = now();
    const approver = request.waitingFor!;
    const { decider, via } = resolveChain(request, data.standIns, data.budgetEvents, Date.parse(at));
    const inChain = (who: string): boolean => {
      if (decider === approver) return false;
      const today = at.slice(0, 10);
      const seen = new Set([approver]);
      let current = approver;
      for (;;) {
        const entry = data.standIns.findLast(
          (s) =>
            s.person === current &&
            s.cancelledAt === undefined &&
            s.from <= today &&
            today <= s.to &&
            request.amount <= (s.upTo ?? Infinity),
        );
        if (!entry || entry.standIn === null || seen.has(entry.standIn)) return false;
        current = entry.standIn;
        if (current === who) return true;
        seen.add(current);
      }
    };
    if (by !== approver && by !== decider && !inChain(by)) {
      throw new Refused(`Request ${id} does not wait for ${by}`);
    }
    const usedVia = by === approver ? [] : via;
    request.decisions.push({ by, for: approver, verdict, at, ...(usedVia.length ? { via: usedVia } : {}) });
    if (verdict === 'rejected') {
      close(request, 'rejected');
    } else {
      goOn(data, request, by, at);
      if (request.status === 'approved') {
        const closing = request.decisions.at(-1)!;
        if (closing.by !== closing.for && closing.via?.length) {
          for (const entryId of closing.via) {
            data.budgetEvents.push({ entryId, delta: request.amount, at });
          }
        }
      }
    }
    store.save(data);
    return request;
  }

  /** The request starts again, because nobody has agreed to the new amount. */
  function changeAmount(id: number, by: string, amount: number): Request {
    checkAmount(amount);
    const data = store.load();
    const request = findWaiting(data, id);
    if (request.requester !== by) throw new Refused(`Request ${id} belongs to ${request.requester}`);
    for (const decision of request.decisions) decision.void = true;
    request.amount = amount;
    request.waitingFor = person(by).manager;
    request.waitingSince = now();
    store.save(data);
    return request;
  }

  function takeBack(id: number, by: string): Request {
    const data = store.load();
    const request = find(data, id);
    const at = now();
    if (request.status === 'approved') {
      const last = request.decisions.at(-1);
      const approver = last ? (last.for ?? last.by) : undefined;
      if (!last || last.void || last.by === approver || by !== approver || last.at.slice(0, 10) !== at.slice(0, 10)) {
        throw new Refused(`${by} cannot take back closed request ${id}`);
      }
      request.decisions.pop();
      request.status = 'waiting';
      request.waitingFor = approver;
      request.waitingSince = at;
      if (last.via?.length) {
        for (const entryId of last.via) {
          data.budgetEvents.push({ entryId, delta: -request.amount, at });
        }
      }
      store.save(data);
      return request;
    }
    if (request.status !== 'waiting') throw new Refused(`Request ${id} is closed`);
    const index = request.decisions.findLastIndex((d) => !d.void && !d.counted);
    const yes = request.decisions[index];
    if (!yes || (by !== yes.by && by !== yes.for)) throw new Refused(`${by} did not give the latest yes`);
    // Entries after it were only added because this yes brought the request there.
    request.decisions.length = index;
    request.waitingFor = yes.for;
    request.waitingSince = at;
    store.save(data);
    return request;
  }

  function get(id: number): Request {
    return find(store.load(), id);
  }

  function history(id: number): Decision[] {
    return get(id).decisions;
  }

  function inbox(who: string): Request[] {
    const { requests, standIns, budgetEvents } = store.load();
    const atMs = Date.parse(now());
    return requests
      .filter((r) => r.status === 'waiting' && resolveChain(r, standIns, budgetEvents, atMs).decider === who)
      .sort((a, b) => Date.parse(a.waitingSince) - Date.parse(b.waitingSince) || a.id - b.id);
  }

  function nameStandIn({ person: approver, standIn, from, to, upTo, budget }: StandInInput): StandIn {
    person(approver);
    if (standIn !== null) person(standIn);
    if (approver === standIn) throw new Refused('Nobody is a stand-in for themselves');
    if (!isDay(from) || !isDay(to) || to < from) throw new Refused('We need a first day and a last day');
    if (upTo !== undefined) checkAmount(upTo);
    if (budget !== undefined) {
      if (standIn === null) throw new Refused('A pause entry cannot have a budget');
      checkAmount(budget);
    }
    const data = store.load();
    const entry: StandIn = {
      id: data.nextStandInId,
      person: approver,
      standIn,
      from,
      to,
      upTo,
      budget,
      createdAt: now(),
    };
    data.nextStandInId += 1;
    data.standIns.push(entry);
    store.save(data);
    return entry;
  }

  function cancelStandIn(id: number): void {
    const data = store.load();
    const entry = data.standIns.find((s) => s.id === id);
    if (!entry || entry.cancelledAt !== undefined) throw new Refused(`Cannot cancel stand-in ${id}`);
    entry.cancelledAt = now();
    store.save(data);
  }

  return { submit, decide, changeAmount, takeBack, get, history, inbox, nameStandIn, cancelStandIn };
}
