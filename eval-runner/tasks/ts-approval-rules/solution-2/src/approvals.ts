import { Refused } from './errors.ts';
import { chargeBudget, isValidDay, refundBudget, resolveDecider } from './standins.ts';
import type { Store } from './store.ts';
import { monthlyTotals, standInMonthlyTotal } from './totals.ts';
import type {
  Data,
  Decision,
  NameStandInOptions,
  People,
  Person,
  Request,
  StandIn,
  Verdict,
} from './types.ts';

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
    if (!Number.isSafeInteger(amount) || amount < 1) {
      throw new Refused('An amount is a whole number, 1 or more');
    }
  }

  function close(request: Request, status: Verdict): void {
    request.status = status;
    request.waitingFor = null;
  }

  function canCloseAt(
    data: Data,
    approverId: string,
    deciderId: string,
    request: Request,
    at: string,
  ): boolean {
    const { manager, limit } = person(approverId);
    if (manager === null) return true;

    const nonVoidApproved = request.decisions.filter((d) => !d.void && d.verdict === 'approved');
    if (nonVoidApproved.length >= 2) {
      const distinctBy = new Set(nonVoidApproved.map((d) => d.by));
      if (distinctBy.size < 2) return false;
    }

    const month = at.slice(0, 7);
    const fullUsed = monthlyTotals(data.requests, month).get(approverId) ?? 0;
    if (fullUsed + request.amount > limit) return false;

    if (deciderId !== approverId) {
      const standInUsed = standInMonthlyTotal(data.requests, month, approverId);
      if (standInUsed + request.amount > Math.floor(limit / 2)) return false;
    }

    return true;
  }

  function hasApprovedAsStandIn(request: Request, personId: string): boolean {
    return request.decisions.some(
      (d) => !d.void && d.verdict === 'approved' && d.by === personId && (d.for ?? d.by) !== personId,
    );
  }

  function isRule63Entry(decisions: Decision[], index: number): boolean {
    const d = decisions[index];
    if (d.void || d.verdict !== 'approved' || d.by !== (d.for ?? d.by)) return false;
    for (let i = 0; i < index; i += 1) {
      const prev = decisions[i];
      if (!prev.void && prev.verdict === 'approved' && prev.by === d.by && (prev.for ?? prev.by) !== prev.by) {
        return true;
      }
    }
    return false;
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
    const approver = request.waitingFor!;
    const atDate = clock();
    const at = atDate.toISOString();
    const resolved = resolveDecider(data, request, atDate.getTime());

    if (by !== approver && by !== resolved.decider) {
      throw new Refused(`Request ${id} does not wait for ${by}`);
    }

    const usedEntries = by === approver ? [] : resolved.entries;
    request.decisions.push({ by, for: approver, verdict, at });

    if (verdict === 'rejected') {
      close(request, 'rejected');
      store.save(data);
      return request;
    }

    if (canCloseAt(data, approver, by, request, at)) {
      close(request, 'approved');
      chargeBudget(data, request.id, request.amount, usedEntries, at);
      store.save(data);
      return request;
    }

    let nextApprover = person(approver).manager!;
    const seen63 = new Set<string>();
    while (true) {
      request.waitingFor = nextApprover;
      request.waitingSince = at;
      if (seen63.has(nextApprover) || !hasApprovedAsStandIn(request, nextApprover)) {
        break;
      }
      seen63.add(nextApprover);
      request.decisions.push({ by: nextApprover, for: nextApprover, verdict: 'approved', at });
      if (canCloseAt(data, nextApprover, nextApprover, request, at)) {
        close(request, 'approved');
        break;
      }
      nextApprover = person(nextApprover).manager!;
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
      if (
        !last ||
        last.void ||
        last.verdict !== 'approved' ||
        !approver ||
        last.by === approver ||
        by !== approver ||
        at.slice(0, 10) !== last.at.slice(0, 10)
      ) {
        throw new Refused(`${by} cannot take back closed request ${id}`);
      }
      request.decisions.pop();
      request.status = 'waiting';
      request.waitingFor = approver;
      request.waitingSince = at;
      refundBudget(data, request.id, at);
      store.save(data);
      return request;
    }

    if (request.status !== 'waiting') throw new Refused(`Request ${id} is closed`);

    let targetIndex = request.decisions.length - 1;
    while (targetIndex >= 0 && isRule63Entry(request.decisions, targetIndex)) {
      targetIndex -= 1;
    }
    const target = targetIndex >= 0 ? request.decisions[targetIndex] : undefined;
    const targetApprover = target ? (target.for ?? target.by) : undefined;
    if (
      !target ||
      target.void ||
      target.verdict !== 'approved' ||
      (by !== target.by && by !== targetApprover)
    ) {
      throw new Refused(`${by} did not give the latest yes`);
    }

    request.decisions.splice(targetIndex);
    request.waitingFor = targetApprover!;
    request.waitingSince = at;
    store.save(data);
    return request;
  }

  function get(id: number): Request {
    return find(store.load(), id);
  }

  function history(id: number): Decision[] {
    return get(id).decisions.map((d) => (d.for !== undefined ? d : { ...d, for: d.by }));
  }

  function inbox(who: string): Request[] {
    const data = store.load();
    const atMs = clock().getTime();
    return data.requests
      .filter((r) => r.status === 'waiting' && resolveDecider(data, r, atMs).decider === who)
      .sort((a, b) => Date.parse(a.waitingSince) - Date.parse(b.waitingSince) || a.id - b.id);
  }

  function nameStandIn({
    person: personId,
    standIn,
    from,
    to,
    upTo,
    budget,
  }: NameStandInOptions): StandIn {
    person(personId);
    if (standIn !== null) {
      if (typeof standIn !== 'string') throw new Refused('Invalid stand-in');
      person(standIn);
    }
    if (standIn === personId) throw new Refused('Cannot name oneself as stand-in');
    if (!isValidDay(from) || !isValidDay(to)) throw new Refused('Invalid day');
    if (to < from) throw new Refused('End day cannot be before start day');
    if (upTo !== undefined) checkAmount(upTo);
    if (budget !== undefined) {
      if (standIn === null) throw new Refused('A null stand-in cannot have a budget');
      checkAmount(budget);
    }

    const data = store.load();
    const id = data.nextStandInId ?? 1;
    const entry: StandIn = {
      id,
      person: personId,
      standIn,
      from,
      to,
      ...(upTo !== undefined ? { upTo } : {}),
      ...(budget !== undefined ? { budget } : {}),
      createdAt: now(),
    };
    data.nextStandInId = id + 1;
    data.standIns ??= [];
    data.standIns.push(entry);
    store.save(data);
    return entry;
  }

  function cancelStandIn(id: number): StandIn {
    const data = store.load();
    const entry = (data.standIns ?? []).find((s) => s.id === id);
    if (!entry || entry.cancelledAt !== undefined) {
      throw new Refused(`Cannot cancel stand-in ${id}`);
    }
    entry.cancelledAt = now();
    store.save(data);
    return entry;
  }

  return { submit, decide, changeAmount, takeBack, get, history, inbox, nameStandIn, cancelStandIn };
}
