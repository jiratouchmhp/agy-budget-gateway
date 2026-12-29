import { Refused } from './errors.ts';
import type { Store } from './store.ts';
import { monthlyTotals } from './totals.ts';
import type { Data, Decision, People, Person, Request, Verdict } from './types.ts';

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

  function isWithinLimit(data: Data, id: string, amount: number, at: string): boolean {
    const { manager, limit } = person(id);
    if (manager === null) return true;
    const used = monthlyTotals(data.requests, at.slice(0, 7)).get(id) ?? 0;
    return used + amount <= limit;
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
    if (request.waitingFor !== by) throw new Refused(`Request ${id} does not wait for ${by}`);
    const at = now();
    request.decisions.push({ by, verdict, at });
    if (verdict === 'rejected') {
      close(request, 'rejected');
    } else if (isWithinLimit(data, by, request.amount, at)) {
      close(request, 'approved');
    } else {
      request.waitingFor = person(by).manager;
      request.waitingSince = at;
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
    const request = findWaiting(data, id);
    const last = request.decisions.at(-1);
    if (!last || last.void || last.by !== by) throw new Refused(`${by} did not give the latest yes`);
    request.decisions.pop();
    request.waitingFor = last.by;
    request.waitingSince = now();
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
    return store
      .load()
      .requests.filter((r) => r.waitingFor === who)
      .sort((a, b) => Date.parse(a.waitingSince) - Date.parse(b.waitingSince) || a.id - b.id);
  }

  return { submit, decide, changeAmount, takeBack, get, history, inbox };
}
