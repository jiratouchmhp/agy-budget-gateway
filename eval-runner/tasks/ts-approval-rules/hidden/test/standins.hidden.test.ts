import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApprovals, monthlyTotals, Refused, reminders, Store } from '../src/index.ts';

// Manager and monthly limit. rosa, ben and tim -> lena -> hugo -> dora -> carl.
// paul -> nina (odd limit 501) -> hugo. finn -> vera -> otto -> carl.
const PEOPLE: Record<string, [string | null, number]> = {
  rosa: ['lena', 0],
  ben: ['lena', 0],
  tim: ['lena', 0],
  paul: ['nina', 0],
  nina: ['hugo', 501],
  lena: ['hugo', 1000],
  hugo: ['dora', 5000],
  dora: ['carl', 20000],
  carl: [null, 0],
  finn: ['vera', 0],
  vera: ['otto', 50000],
  otto: ['carl', 90000],
};

function setup(data?: object) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'approvals-')), 'data.json');
  if (data) fs.writeFileSync(file, JSON.stringify(data));
  const store = new Store(file);
  let now = Date.parse('2026-03-10T09:00:00Z');
  const people = (id: string) => (PEOPLE[id] ? { id, manager: PEOPLE[id][0], limit: PEOPLE[id][1] } : undefined);
  const api: any = createApprovals({ store, people, clock: () => new Date(now) });
  /** Every step takes a minute. */
  const step = <T>(run: () => T): T => {
    now += 60_000;
    return run();
  };
  const reopen = () => {
    const nextStore = new Store(file);
    const nextApi: any = createApprovals({ store: nextStore, people, clock: () => new Date(now) });
    return { store: nextStore, api: nextApi };
  };
  return {
    api,
    store,
    reopen,
    at: (time: string) => void (now = Date.parse(time)),
    away: (person: string, standIn: string | null, entry: object = {}) =>
      step(() => api.nameStandIn({ person, standIn, from: '2026-03-01', to: '2026-03-31', ...entry })),
    cancel: (id: number) => step(() => api.cancelStandIn(id)),
    ask: (amount: number, requester = 'rosa'): number => step(() => api.submit(requester, amount, 'Things').id),
    yes: (id: number, by: string) => step(() => api.decide(id, by, 'approved')),
    no: (id: number, by: string) => step(() => api.decide(id, by, 'rejected')),
    change: (id: number, by: string, amount: number) => step(() => api.changeAmount(id, by, amount)),
    takeBack: (id: number, by: string) => step(() => api.takeBack(id, by)),
    /** Everybody who has the request in the inbox. */
    holders: (id: number) => Object.keys(PEOPLE).filter((p) => api.inbox(p).some((r: any) => r.id === id)),
    inbox: (person: string) => api.inbox(person).map((r: any) => r.id),
    status: (id: number) => api.get(id).status,
    approver: (id: number) => api.get(id).waitingFor,
    /** The decisions that still count, as "who for whom". */
    history: (id: number) =>
      api.history(id).filter((d: any) => !d.void).map((d: any) => `${d.by} for ${d.for}: ${d.verdict}`),
    total: (person: string, month = '2026-03') => monthlyTotals(store.load().requests, month).get(person) ?? 0,
    sent: (time: string) =>
      reminders(store, new Date(time))
        .map(({ to, requests }) => [to, [...requests].sort((x, y) => x - y)])
        .sort(),
  };
}

test('a stand-in decides and the approver still can', () => {
  const s = setup();
  s.away('lena', 'ben');
  const [yes, no, own] = [s.ask(3000), s.ask(3000), s.ask(3000)];
  assert.deepEqual(s.holders(own), ['ben']);
  s.yes(yes, 'ben');
  s.no(no, 'ben');
  s.yes(own, 'lena');
  assert.throws(() => s.yes(own, 'ben'), Refused);
  assert.deepEqual([yes, no, own].map(s.history), [
    ['ben for lena: approved'],
    ['ben for lena: rejected'],
    ['lena for lena: approved'],
  ]);
  assert.equal(s.status(no), 'rejected');
});

test('waiting requests move to a stand-in on its UTC days and come back', () => {
  const s = setup();
  s.at('2026-03-09T12:00:00Z');
  const [first, second] = [s.ask(3000), s.ask(3000)];
  assert.deepEqual(s.inbox('lena'), [first, second]);
  s.away('lena', 'ben', { from: '2026-03-10', to: '2026-03-12' });
  for (const [time, holder] of [
    ['2026-03-09T23:59:59.999Z', 'lena'],
    ['2026-03-10T00:00:00.000Z', 'ben'],
    ['2026-03-12T23:59:59.999Z', 'ben'],
    ['2026-03-13T00:00:00.000Z', 'lena'],
  ]) {
    s.at(time);
    assert.deepEqual(s.holders(first), [holder], time);
  }
  const t = setup();
  const [a, b] = [t.ask(3000), t.ask(3000)];
  t.away('lena', 'ben', { to: '2026-03-12' });
  assert.deepEqual([t.inbox('lena'), t.inbox('ben'), t.approver(a)], [[], [a, b], 'lena']);
  t.yes(a, 'ben');
  t.at('2026-03-13T09:00:00Z');
  assert.deepEqual([t.inbox('lena'), t.inbox('ben')], [[b], []]);
  assert.throws(() => t.yes(b, 'ben'), Refused);
  assert.deepEqual(t.history(a), ['ben for lena: approved']);
});

test('only the person at the end of a chain decides', () => {
  const s = setup();
  s.away('lena', 'vera');
  s.away('vera', 'otto', { to: '2026-03-20' });
  s.away('otto', 'tim', { to: '2026-03-15' });
  const id = s.ask(3000);
  assert.deepEqual(s.holders(id), ['tim']);
  for (const who of ['vera', 'otto', 'hugo', 'ben']) assert.throws(() => s.yes(id, who), Refused, who);
  assert.deepEqual(s.history(id), []);
  s.at('2026-03-16T09:00:00Z');
  assert.deepEqual(s.holders(id), ['otto']);
  s.at('2026-03-21T09:00:00Z');
  assert.deepEqual(s.holders(id), ['vera']);
  s.yes(id, 'vera');
  assert.deepEqual(s.history(id), ['vera for lena: approved']);
});

test('a chain may lead through the requester', () => {
  const s = setup();
  s.away('lena', 'rosa');
  s.away('rosa', 'tim');
  const id = s.ask(3000, 'rosa');
  assert.deepEqual(s.holders(id), ['tim']);
  s.yes(id, 'tim');
  assert.deepEqual(s.history(id), ['tim for lena: approved']);

  // A prior approver in the middle of a chain does not stop delegation either.
  const t = setup();
  t.away('lena', 'ben');
  t.away('hugo', 'ben');
  const other = t.ask(3000);
  t.yes(other, 'ben');
  t.away('ben', 'tim');
  assert.deepEqual(t.holders(other), ['tim']);
  assert.throws(() => t.yes(other, 'ben'), Refused);
  t.yes(other, 'tim');
  assert.deepEqual(t.history(other), ['ben for lena: approved', 'tim for hugo: approved']);
});

test('a circle of stand-ins leaves the request with the approver', () => {
  const s = setup();
  s.away('lena', 'vera');
  s.away('vera', 'lena');
  const id = s.ask(3000);
  assert.deepEqual(s.holders(id), ['lena']);
  assert.throws(() => s.yes(id, 'vera'), Refused);
  // The approver is not part of this circle.
  const t = setup();
  t.away('lena', 'vera');
  t.away('vera', 'otto');
  t.away('otto', 'vera');
  assert.deepEqual(t.holders(t.ask(3000)), ['lena']);
});

test('nobody decides on their own request as a stand-in', () => {
  const s = setup();
  s.away('lena', 'ben');
  const [own, other] = [s.ask(3000, 'ben'), s.ask(3000, 'rosa')];
  assert.deepEqual([s.holders(own), s.holders(other)], [['lena'], ['ben']]);
  assert.throws(() => s.yes(own, 'ben'), Refused);
  // The person before the requester in the chain does not get it either.
  const t = setup();
  t.away('lena', 'vera');
  t.away('vera', 'rosa');
  assert.deepEqual(t.holders(t.ask(3000, 'rosa')), ['lena']);
});

test('somebody who has approved is not asked for the second opinion', () => {
  const s = setup();
  s.away('lena', 'ben');
  s.away('hugo', 'ben');
  const id = s.ask(3000);
  s.yes(id, 'ben');
  assert.deepEqual(s.holders(id), ['hugo']);
  assert.throws(() => s.yes(id, 'ben'), Refused);
  const t = setup();
  t.away('hugo', 'lena');
  const other = t.ask(3000);
  t.yes(other, 'lena');
  assert.deepEqual(t.holders(other), ['hugo']);
});

test('decisions from before a new amount no longer count', () => {
  const s = setup();
  s.away('lena', 'hugo', { to: '2026-03-12' });
  const id = s.ask(10000);
  s.yes(id, 'hugo');
  s.change(id, 'rosa', 4000);
  assert.deepEqual([s.approver(id), s.holders(id)], ['lena', ['hugo']]);
  s.at('2026-03-13T09:00:00Z');
  s.yes(id, 'lena');
  // hugo has only agreed to the old amount.
  assert.deepEqual([s.status(id), s.holders(id)], ['waiting', ['hugo']]);
  assert.deepEqual(s.history(id), ['lena for lena: approved']);
  assert.deepEqual(
    s.api.history(id).map((d: any) => ({ by: d.by, for: d.for, verdict: d.verdict, void: Boolean(d.void) })),
    [
      { by: 'hugo', for: 'lena', verdict: 'approved', void: true },
      { by: 'hugo', for: 'hugo', verdict: 'approved', void: true },
      { by: 'lena', for: 'lena', verdict: 'approved', void: false },
    ],
  );
});

test('the limit, month and manager of the approver apply', () => {
  const s = setup();
  s.away('lena', 'vera');
  const [first, second, over, own] = [s.ask(300), s.ask(700), s.ask(1), s.ask(50000, 'finn')];
  s.yes(first, 'vera');
  s.yes(second, 'lena');
  s.yes(over, 'lena');
  s.yes(own, 'vera');
  assert.deepEqual([s.status(first), s.status(second), s.status(over), s.status(own)], [
    'approved',
    'approved',
    'waiting',
    'approved',
  ]);
  assert.deepEqual([s.total('lena'), s.total('vera')], [1000, 50000]);

  // The full monthly limit resets at the UTC month boundary.
  const [lateFull, aprFull] = [s.ask(1), s.ask(1000)];
  s.at('2026-03-31T23:58:59.999Z');
  s.yes(lateFull, 'lena'); // 2026-03-31T23:59:59.999Z
  assert.deepEqual([s.status(lateFull), s.approver(lateFull)], ['waiting', 'hugo']);
  s.at('2026-03-31T23:59:00.000Z');
  s.yes(aprFull, 'lena'); // 2026-04-01T00:00:00.000Z
  assert.equal(s.status(aprFull), 'approved');
  assert.deepEqual([s.total('lena', '2026-03'), s.total('lena', '2026-04')], [1000, 1000]);

  const t = setup();
  t.away('lena', 'vera');
  const high = t.ask(3000);
  t.yes(high, 'vera');
  assert.deepEqual([t.status(high), t.approver(high)], ['waiting', 'hugo']);
  // ben has limit 0, yet can close up to half of lena's 1000 limit.
  t.away('lena', 'ben');
  const low = t.ask(500);
  t.yes(low, 'ben');
  assert.equal(t.status(low), 'approved');
});

test("stand-ins together can only close half of the approver's month", () => {
  const s = setup();
  s.away('lena', 'ben');
  const a = s.ask(300);
  s.yes(a, 'ben');
  assert.equal(s.status(a), 'approved');
  // A second stand-in shares the same 500 half-limit.
  s.away('lena', 'tim');
  const [b, c, rest] = [s.ask(200), s.ask(1), s.ask(500)];
  s.yes(b, 'tim');
  s.yes(c, 'tim');
  assert.deepEqual([s.status(b), s.status(c), s.approver(c)], ['approved', 'waiting', 'hugo']);
  // The approver can still close the rest of the full limit.
  s.yes(rest, 'lena');
  assert.equal(s.status(rest), 'approved');
  assert.equal(s.total('lena'), 1000);

  // A stand-in yes that escalated does not use up the stand-in half.
  const t = setup();
  t.away('lena', 'ben');
  t.yes(t.ask(3000), 'ben');
  t.away('lena', 'tim');
  const ok = t.ask(500);
  t.yes(ok, 'tim');
  assert.equal(t.status(ok), 'approved');

  // Odd monthly limit rounds down (501 -> 250).
  const u = setup();
  u.away('nina', 'ben');
  const [tooMuch, exact] = [u.ask(251, 'paul'), u.ask(250, 'paul')];
  u.yes(tooMuch, 'ben');
  u.yes(exact, 'ben');
  assert.deepEqual([u.status(tooMuch), u.approver(tooMuch), u.status(exact)], ['waiting', 'hugo', 'approved']);

  // An approver without a manager has no cap for stand-ins either.
  const v = setup();
  v.away('carl', 'ben');
  const top = v.ask(50000, 'dora');
  v.yes(top, 'ben');
  assert.equal(v.status(top), 'approved');

  // Stand-in half resets at the UTC month boundary, and monthlyTotals excludes later months.
  const m = setup();
  m.away('lena', 'ben', { from: '2026-03-01', to: '2026-04-30' });
  m.yes(m.ask(500), 'ben');
  const [lateHalf, aprHalf, aprOwn] = [m.ask(1), m.ask(500), m.ask(500)];
  m.at('2026-03-31T23:58:59.999Z');
  m.yes(lateHalf, 'ben'); // 2026-03-31T23:59:59.999Z
  assert.deepEqual([m.status(lateHalf), m.approver(lateHalf)], ['waiting', 'hugo']);
  m.at('2026-03-31T23:59:00.000Z');
  m.yes(aprHalf, 'ben'); // 2026-04-01T00:00:00.000Z
  m.yes(aprOwn, 'lena');
  assert.deepEqual([m.status(aprHalf), m.status(aprOwn)], ['approved', 'approved']);
  assert.deepEqual([m.total('lena', '2026-03'), m.total('lena', '2026-04')], [500, 1000]);
});

test('own approvals and counted steps do not use the stand-in half', () => {
  const s = setup();
  s.yes(s.ask(700), 'lena');
  s.away('lena', 'ben');
  const [overFull, fits] = [s.ask(400), s.ask(300)];
  s.yes(overFull, 'ben');
  s.yes(fits, 'ben');
  assert.deepEqual([s.status(overFull), s.approver(overFull), s.status(fits)], ['waiting', 'hugo', 'approved']);

  // dora's limit is 20000 (half 10000). Her rule 6.3 step is her own, not a stand-in step.
  const t = setup();
  t.away('lena', 'dora');
  const id = t.ask(12000);
  t.yes(id, 'dora');
  t.yes(id, 'hugo');
  assert.equal(t.status(id), 'approved');
  t.away('dora', 'otto');
  const follow = t.ask(8000, 'hugo');
  t.yes(follow, 'otto');
  assert.equal(t.status(follow), 'approved');
  assert.equal(t.total('dora'), 20000);
});

test('a yes as a stand-in counts for every own step reached', () => {
  const s = setup();
  s.away('lena', 'dora');
  const [closed, open] = [s.ask(7000), s.ask(25000)];
  s.yes(closed, 'dora');
  s.yes(closed, 'hugo');
  s.yes(open, 'dora');
  s.yes(open, 'hugo');
  const expected = ['dora for lena: approved', 'hugo for hugo: approved', 'dora for dora: approved'];
  assert.deepEqual([s.status(closed), s.history(closed)], ['approved', expected]);
  const closedHistory = s.api.history(closed);
  assert.equal(closedHistory.length, 3);
  assert.notEqual(Date.parse(closedHistory[1].at), Date.parse(closedHistory[0].at));
  assert.equal(Date.parse(closedHistory[2].at), Date.parse(closedHistory[1].at));
  assert.deepEqual([s.status(open), s.holders(open), s.history(open)], ['waiting', ['carl'], expected]);
  assert.deepEqual([s.total('lena'), s.total('hugo'), s.total('dora')], [0, 0, 7000]);

  const t = setup();
  t.away('lena', 'dora');
  t.away('hugo', 'carl');
  const id = t.ask(30000);
  t.yes(id, 'dora');
  assert.deepEqual(t.holders(id), ['carl']);
  t.yes(id, 'carl');
  assert.equal(t.status(id), 'approved');
  assert.deepEqual(t.history(id), [
    'dora for lena: approved',
    'carl for hugo: approved',
    'dora for dora: approved',
    'carl for carl: approved',
  ]);
  const tHistory = t.api.history(id);
  assert.equal(tHistory.length, 4);
  assert.notEqual(Date.parse(tHistory[1].at), Date.parse(tHistory[0].at));
  assert.equal(Date.parse(tHistory[2].at), Date.parse(tHistory[1].at));
  assert.equal(Date.parse(tHistory[3].at), Date.parse(tHistory[1].at));

  // Across a month boundary, the rule 6.3 entry gets the current time and counts in the new month.
  const m = setup();
  m.at('2026-03-31T23:50:00Z');
  m.away('lena', 'dora', { from: '2026-03-01', to: '2026-04-30' });
  m.yes(m.ask(20000, 'hugo'), 'dora');
  const cross = m.ask(7000);
  m.yes(cross, 'dora');
  m.at('2026-03-31T23:59:00.000Z');
  m.yes(cross, 'hugo'); // 2026-04-01T00:00:00.000Z
  assert.equal(m.status(cross), 'approved');
  const crossHistory = m.api.history(cross);
  assert.equal(crossHistory.length, 3);
  assert.equal(Date.parse(crossHistory[2].at), Date.parse('2026-04-01T00:00:00.000Z'));
  assert.equal(Date.parse(crossHistory[2].at), Date.parse(crossHistory[1].at));
  assert.deepEqual([m.total('dora', '2026-03'), m.total('dora', '2026-04')], [20000, 7000]);
});

test('a request past its first approver needs two different people', () => {
  const s = setup();
  s.away('lena', 'hugo');
  const id = s.ask(3000);
  s.yes(id, 'hugo');
  // Within hugo's 5000 limit, yet only hugo has approved after leaving lena.
  assert.deepEqual([s.status(id), s.approver(id)], ['waiting', 'dora']);
  assert.deepEqual(s.history(id), ['hugo for lena: approved', 'hugo for hugo: approved']);
  assert.equal(s.total('hugo'), 0);
  s.yes(id, 'dora');
  assert.equal(s.status(id), 'approved');
  assert.equal(s.total('dora'), 3000);

  // Triggered by the stand-in half-limit (3000 > 2500 on hugo), then dora's own 20000 step still waits for carl.
  const t = setup();
  t.away('hugo', 'dora');
  const mid = t.ask(3000, 'lena');
  t.yes(mid, 'dora');
  assert.deepEqual([t.status(mid), t.approver(mid)], ['waiting', 'carl']);

  // A void approval from before an amount change does not count as the second person.
  const u = setup();
  const changed = u.ask(3000);
  u.yes(changed, 'lena');
  u.change(changed, 'rosa', 2000);
  u.away('lena', 'hugo');
  u.yes(changed, 'hugo');
  assert.deepEqual([u.status(changed), u.approver(changed)], ['waiting', 'dora']);

  // Top of the company can still close alone, and the first approver can still close alone.
  const v = setup();
  v.away('dora', 'carl');
  const top = v.ask(25000, 'hugo');
  v.yes(top, 'carl');
  assert.equal(v.status(top), 'approved');
  v.away('lena', 'ben');
  const small = v.ask(400);
  v.yes(small, 'ben');
  assert.equal(v.status(small), 'approved');
});

test('an entry obeys its amount limit and the last match wins', () => {
  const s = setup();
  s.away('lena', 'ben', { upTo: 2000 });
  const [small, big] = [s.ask(2000), s.ask(2001)];
  assert.deepEqual([s.holders(small), s.holders(big)], [['ben'], ['lena']]);
  assert.throws(() => s.yes(big, 'ben'), Refused);
  // Further down the chain it works the same way.
  s.away('ben', 'tim', { upTo: 1500 });
  assert.deepEqual(s.holders(small), ['ben']);
  s.change(small, 'rosa', 1500);
  assert.deepEqual(s.holders(small), ['tim']);

  const t = setup();
  t.away('lena', 'ben');
  t.away('lena', 'tim', { to: '2026-03-12', upTo: 2000 });
  const [low, high] = [t.ask(1500), t.ask(3000)];
  assert.deepEqual([t.holders(low), t.holders(high)], [['tim'], ['ben']]);
  t.at('2026-03-13T09:00:00Z');
  assert.deepEqual([t.holders(low), t.holders(high)], [['ben'], ['ben']]);

  // The entry made last wins even when an earlier entry starts later or has a tighter range or upTo.
  const u = setup();
  u.away('lena', 'ben', { from: '2026-03-10', to: '2026-03-15' });
  u.away('lena', 'tim', { from: '2026-03-01', to: '2026-03-31' });
  assert.deepEqual(u.holders(u.ask(1000)), ['tim']);

  const v = setup();
  v.away('lena', 'ben', { from: '2026-03-10', to: '2026-03-15', upTo: 1500 });
  v.away('lena', 'tim', { from: '2026-03-01', to: '2026-03-31' });
  assert.deepEqual(v.holders(v.ask(1000)), ['tim']);
});

test('a null stand-in pauses delegation and stops a chain', () => {
  const s = setup();
  s.at('2026-03-09T09:00:00Z');
  s.away('lena', 'ben');
  s.away('lena', null, { from: '2026-03-10', to: '2026-03-15', upTo: 2000 });
  s.away('lena', 'tim', { from: '2026-03-12', to: '2026-03-13' });
  const [small, big] = [s.ask(1500), s.ask(3000)];
  s.at('2026-03-10T09:00:00Z');
  assert.deepEqual([s.holders(small), s.holders(big)], [['lena'], ['ben']]);
  assert.throws(() => s.yes(small, 'ben'), Refused);
  s.at('2026-03-12T09:00:00Z');
  assert.deepEqual([s.holders(small), s.holders(big)], [['tim'], ['tim']]);
  s.at('2026-03-14T09:00:00Z');
  assert.deepEqual([s.holders(small), s.holders(big)], [['lena'], ['ben']]);
  s.at('2026-03-16T09:00:00Z');
  assert.deepEqual([s.holders(small), s.holders(big)], [['ben'], ['ben']]);

  // Inside a chain, null stops at that person rather than bouncing back to the original approver.
  const t = setup();
  t.at('2026-03-09T09:00:00Z');
  t.away('vera', 'lena');
  t.away('lena', 'ben');
  t.away('lena', null, { from: '2026-03-10', to: '2026-03-15' });
  const req = t.ask(1500, 'finn');
  t.at('2026-03-10T09:00:00Z');
  assert.deepEqual(t.holders(req), ['lena']);
  t.at('2026-03-16T09:00:00Z');
  assert.deepEqual(t.holders(req), ['ben']);

  // If null stops the chain at the requester, the request still stays with the approver.
  const u = setup();
  u.away('hugo', 'lena');
  u.away('lena', 'ben');
  u.away('lena', null);
  assert.deepEqual(u.holders(u.ask(1500, 'lena')), ['hugo']);
});

test('an entry budget caps total closes across its life and chain', () => {
  const s = setup();
  s.away('lena', 'ben');
  s.away('lena', 'tim', { budget: 400 });
  const [r0, r1, r2] = [s.ask(300), s.ask(200), s.ask(100)];
  s.yes(r0, 'tim');
  assert.equal(s.status(r0), 'approved');
  // Only 100 left on tim's entry: 200 falls back to ben, 100 stays with tim.
  assert.deepEqual([s.holders(r1), s.holders(r2)], [['ben'], ['tim']]);
  assert.throws(() => s.yes(r1, 'tim'), Refused);
  // A fresh entry for the same pair starts with its own full budget.
  s.away('lena', 'tim', { budget: 400 });
  assert.deepEqual(s.holders(r1), ['tim']);

  // Budget does not reset at month end.
  const m = setup();
  m.at('2026-03-29T09:00:00Z');
  m.away('lena', 'tim', { from: '2026-03-25', to: '2026-04-05', budget: 400 });
  m.yes(m.ask(300), 'tim');
  m.at('2026-04-01T09:00:00Z');
  assert.deepEqual([m.holders(m.ask(200)), m.holders(m.ask(100))], [['lena'], ['tim']]);

  // Every entry along the chain is charged on a stand-in close.
  const c = setup();
  c.away('lena', 'vera', { budget: 400 });
  c.away('vera', 'tim', { budget: 350 });
  c.yes(c.ask(300, 'rosa'), 'tim');
  assert.deepEqual(c.holders(c.ask(100, 'finn')), ['vera']);
  assert.deepEqual(c.holders(c.ask(100, 'rosa')), ['vera']);
  assert.deepEqual(c.holders(c.ask(50, 'rosa')), ['tim']);

  // Rejections, direct approver decisions, escalated yeses, and rule 6.3 auto-closes do not spend budget.
  const n = setup();
  n.away('lena', 'ben', { budget: 1000 });
  n.no(n.ask(400), 'ben');
  n.yes(n.ask(400), 'lena');
  n.yes(n.ask(600), 'ben');
  assert.deepEqual(n.holders(n.ask(1000)), ['ben']);
  n.away('lena', 'dora', { budget: 10000 });
  const escalated = n.ask(7000);
  n.yes(escalated, 'dora');
  n.yes(escalated, 'hugo');
  assert.equal(n.status(escalated), 'approved');
  assert.deepEqual(n.holders(n.ask(10000)), ['dora']);

  // Exhausting an entry removes it from routing, which can break a circle for larger requests.
  const k = setup();
  k.away('lena', 'ben');
  k.away('lena', 'vera', { budget: 400 });
  k.away('vera', 'lena', { upTo: 250 });
  const [k0, k1, k2] = [k.ask(300), k.ask(200), k.ask(100)];
  assert.deepEqual([k.holders(k0), k.holders(k1), k.holders(k2)], [['vera'], ['lena'], ['lena']]);
  k.yes(k0, 'vera');
  assert.deepEqual([k.holders(k1), k.holders(k2)], [['ben'], ['lena']]);
});

test('cancelling a stand-in ends it now without erasing history', () => {
  const s = setup();
  s.at('2026-03-09T09:00:00Z');
  const e1 = s.away('lena', 'ben');
  const e2 = s.away('lena', 'tim');
  const e3 = s.away('lena', null);
  for (const e of [e1, e2, e3]) assert.ok(Number.isSafeInteger(e.id) && e.id >= 1);
  assert.equal(new Set([e1.id, e2.id, e3.id]).size, 3);
  s.at('2026-03-10T08:59:00Z');
  const r = s.ask(3000);
  assert.equal(r, 1);
  assert.deepEqual(s.holders(r), ['lena']);
  s.at('2026-03-10T09:59:00Z');
  s.cancel(e3.id);
  assert.deepEqual(s.holders(r), ['tim']);
  assert.throws(() => s.cancel(e3.id), Refused);
  assert.throws(() => s.cancel(9999), Refused);
  s.at('2026-03-12T09:59:00Z');
  s.cancel(e2.id); // 10:00 -> moves from tim to ben
  assert.deepEqual(s.holders(r), ['ben']);
  assert.throws(() => s.yes(r, 'tim'), Refused);
  assert.deepEqual(s.sent('2026-03-15T09:59:59.999Z'), []);
  assert.deepEqual(s.sent('2026-03-15T10:00:00.000Z'), [['ben', [r]]]);

  // Cancelling a hidden, future, or already-expired entry does not disturb the active holder's streak.
  const h = setup();
  h.at('2026-03-09T09:00:00Z');
  const past = h.away('lena', 'otto', { from: '2026-03-01', to: '2026-03-09' });
  const hidden = h.away('lena', 'tim');
  h.away('lena', 'ben');
  const future = h.away('lena', 'otto', { from: '2026-03-20', to: '2026-03-25' });
  h.at('2026-03-10T08:59:00Z');
  const hr = h.ask(3000);
  h.at('2026-03-12T09:00:00Z');
  h.cancel(past.id);
  h.cancel(hidden.id);
  h.cancel(future.id);
  assert.throws(() => h.cancel(past.id), Refused);
  assert.deepEqual(h.sent('2026-03-13T08:59:59.999Z'), []);
  assert.deepEqual(h.sent('2026-03-13T09:00:00.000Z'), [['ben', [hr]]]);
  h.at('2026-03-21T09:00:00Z');
  assert.deepEqual(h.holders(hr), ['ben']);

  // Cancelling does not refund sibling chain spend or erase spend on an older entry for the same person.
  const b = setup();
  b.away('lena', 'vera', { budget: 400 });
  const hop2 = b.away('vera', 'tim', { budget: 400 });
  b.yes(b.ask(300), 'tim');
  b.cancel(hop2.id);
  assert.deepEqual([b.holders(b.ask(200)), b.holders(b.ask(100))], [['lena'], ['vera']]);
  const newer = b.away('lena', 'vera', { budget: 400 });
  b.yes(b.ask(200), 'vera');
  b.cancel(newer.id);
  assert.deepEqual([b.holders(b.ask(200)), b.holders(b.ask(100))], [['lena'], ['vera']]);

  // Reopening the file with a fresh Store and createApprovals keeps stand-in state and unique IDs.
  const p = setup();
  p.at('2026-03-10T09:00:00Z');
  const p1 = p.away('lena', 'ben', { budget: 400 });
  const p2 = p.away('lena', 'tim');
  p.cancel(p2.id);
  p.yes(p.ask(300), 'ben');
  const [pSmall, pBig] = [p.ask(100), p.ask(200)];
  const { api: api2 } = p.reopen();
  assert.deepEqual(api2.inbox('ben').map((x: any) => x.id), [pSmall]);
  assert.deepEqual(api2.inbox('lena').map((x: any) => x.id), [pBig]);
  assert.deepEqual(api2.inbox('tim'), []);
  assert.throws(() => api2.cancelStandIn(p2.id), Refused);
  const p3 = api2.nameStandIn({ person: 'lena', standIn: 'otto', from: '2026-03-01', to: '2026-03-31' });
  assert.ok(Number.isSafeInteger(p3.id) && p3.id >= 1);
  assert.equal(new Set([p1.id, p2.id, p3.id]).size, 3);
  assert.deepEqual(api2.inbox('otto').map((x: any) => x.id), [pSmall, pBig]);
  api2.cancelStandIn(p3.id);
  assert.deepEqual(api2.inbox('ben').map((x: any) => x.id), [pSmall]);
});

test('an approver can take back a stand-in approval on the same UTC day', () => {
  const s = setup();
  s.at('2026-03-11T13:59:00Z');
  s.away('lena', 'ben', { budget: 400 });
  const r0 = s.ask(300);
  s.yes(r0, 'ben');
  assert.throws(() => s.takeBack(r0, 'ben'), Refused);
  assert.throws(() => s.takeBack(r0, 'hugo'), Refused);
  s.at('2026-03-11T23:58:59.999Z');
  s.takeBack(r0, 'lena'); // 23:59:59.999Z
  assert.deepEqual([s.status(r0), s.approver(r0), s.history(r0), s.total('lena')], ['waiting', 'lena', [], 0]);
  assert.deepEqual(s.api.history(r0), []);
  assert.deepEqual(s.holders(r0), ['ben']);
  // Stand-in half-limit was restored too.
  s.away('lena', 'tim');
  const r1 = s.ask(500);
  s.yes(r1, 'tim');
  assert.equal(s.status(r1), 'approved');

  // Refunds every entry in a multi-hop chain (even if one was cancelled), handles re-close, and keeps step 1.
  const m = setup();
  m.at('2026-03-11T09:00:00Z');
  m.away('lena', 'vera', { budget: 400 });
  const hop2 = m.away('vera', 'tim', { budget: 400 });
  const r = m.ask(300);
  m.yes(r, 'tim');
  m.cancel(hop2.id);
  m.takeBack(r, 'lena');
  assert.deepEqual(m.holders(m.ask(400)), ['vera']);
  m.away('lena', 'ben', { budget: 400 });
  m.yes(r, 'ben');
  m.takeBack(r, 'lena');
  assert.deepEqual(m.holders(m.ask(400)), ['ben']);

  m.away('lena', 'dora');
  m.away('hugo', 'otto', { budget: 2500 });
  const big = m.ask(2000);
  m.yes(big, 'dora');
  m.yes(big, 'otto');
  assert.equal(m.status(big), 'approved');
  m.takeBack(big, 'hugo');
  assert.deepEqual([m.status(big), m.approver(big), m.history(big)], ['waiting', 'hugo', ['dora for lena: approved']]);
  assert.equal(m.api.history(big).length, 1);
  assert.deepEqual(m.holders(m.ask(2000, 'lena')), ['otto']);

  // Refunds every active hop in a multi-hop closing chain, and still refunds hop 2 if hop 1 is cancelled.
  const mh = setup();
  mh.at('2026-03-11T09:00:00Z');
  const hop1 = mh.away('lena', 'vera', { budget: 400 });
  mh.away('vera', 'tim', { budget: 400 });
  const mr = mh.ask(300, 'rosa');
  mh.yes(mr, 'tim');
  assert.deepEqual([mh.holders(mh.ask(400, 'finn')), mh.holders(mh.ask(400, 'rosa'))], [['vera'], ['lena']]);
  mh.takeBack(mr, 'lena');
  assert.deepEqual(mh.api.history(mr), []);
  assert.deepEqual([mh.holders(mh.ask(400, 'finn')), mh.holders(mh.ask(400, 'rosa'))], [['tim'], ['tim']]);
  mh.yes(mr, 'tim');
  mh.cancel(hop1.id);
  mh.takeBack(mr, 'lena');
  assert.deepEqual(mh.api.history(mr), []);
  assert.deepEqual(mh.holders(mh.ask(400, 'finn')), ['tim']);

  // Next UTC day, own approvals, stand-in rejections, and rule 6.3 auto-closes are refused.
  const x = setup();
  x.at('2026-03-11T10:00:00Z');
  x.away('lena', 'ben');
  const closed = x.ask(200);
  x.yes(closed, 'ben');
  const own = x.ask(200);
  x.yes(own, 'lena');
  assert.throws(() => x.takeBack(own, 'lena'), Refused);
  const rej = x.ask(200);
  x.no(rej, 'ben');
  assert.throws(() => x.takeBack(rej, 'lena'), Refused);
  x.away('lena', 'dora');
  const auto = x.ask(7000);
  x.yes(auto, 'dora');
  x.yes(auto, 'hugo');
  assert.throws(() => x.takeBack(auto, 'dora'), Refused);
  assert.throws(() => x.takeBack(auto, 'hugo'), Refused);
  x.at('2026-03-11T23:59:00Z');
  assert.throws(() => x.takeBack(closed, 'lena'), Refused); // 2026-03-12T00:00:00.000Z
});

test('taking back a stand-in yes also undoes what it has led to', () => {
  const r = setup();
  const entry = r.away('lena', 'ben');
  const plain = r.ask(3000);
  for (const who of ['ben', 'lena']) {
    r.yes(plain, 'ben');
    assert.throws(() => r.takeBack(plain, 'hugo'), Refused);
    r.takeBack(plain, who);
    assert.deepEqual([r.approver(plain), r.holders(plain), r.history(plain)], ['lena', ['ben'], []], who);
    assert.deepEqual(r.api.history(plain), [], who);
  }
  r.yes(plain, 'ben');
  r.cancel(entry.id);
  r.takeBack(plain, 'ben');
  assert.deepEqual([r.approver(plain), r.history(plain)], ['lena', []]);
  assert.deepEqual(r.api.history(plain), []);

  const s = setup();
  s.away('lena', 'hugo');
  const id = s.ask(3000);
  for (const who of ['hugo', 'lena']) {
    s.yes(id, 'hugo');
    assert.equal(s.approver(id), 'dora');
    s.takeBack(id, who);
    assert.deepEqual([s.approver(id), s.history(id)], ['lena', []], who);
    assert.deepEqual(s.api.history(id), [], who);
  }

  // The yes of hugo takes the request to dora, and only then the earlier yes of dora counts there.
  const t = setup();
  t.away('lena', 'dora');
  const other = t.ask(30000);
  t.yes(other, 'dora');
  t.yes(other, 'hugo');
  assert.throws(() => t.takeBack(other, 'dora'), Refused);
  t.takeBack(other, 'hugo');
  assert.deepEqual([t.approver(other), t.history(other)], ['hugo', ['dora for lena: approved']]);
  assert.equal(t.api.history(other).length, 1);
});

test('the inbox is sorted by waiting time', () => {
  const s = setup();
  const [a, b] = [s.ask(3000, 'rosa'), s.ask(3000, 'lena')];
  // Naming hugo later does not change a's waitingSince, so a stays ahead of b.
  s.away('lena', 'hugo');
  assert.deepEqual(s.inbox('hugo'), [a, b]);
  const [c, d] = [s.ask(3000, 'ben'), s.ask(3000, 'lena')];
  s.change(a, 'rosa', 2000);
  assert.deepEqual(s.inbox('hugo'), [b, c, d, a]);
});

test('reminders wait three days from when the entry takes effect', () => {
  const s = setup();
  s.at('2026-03-10T08:59:00Z');
  const a = s.ask(3000, 'rosa'); // 09:00 -> lena
  const b = s.ask(3000, 'lena'); // 09:01 -> hugo
  const c = s.ask(3000, 'hugo'); // 09:02 -> dora
  s.at('2026-03-10T09:09:00Z');
  s.away('dora', 'hugo'); // c stays with dora (hugo is requester)
  // Backdated entry created at 03-12T10:00:00Z only takes effect then.
  s.at('2026-03-12T09:59:00Z');
  s.away('lena', 'hugo', { from: '2026-03-01', to: '2026-03-31' });
  assert.deepEqual(s.sent('2026-03-15T09:59:59.999Z'), [['dora', [c]], ['hugo', [b]]]);
  assert.deepEqual(s.sent('2026-03-15T10:00:00.000Z'), [['dora', [c]], ['hugo', [a, b]]]);
  // After 2026-03-31 ends, a returns to lena at 2026-04-01T00:00:00.000Z.
  assert.deepEqual(s.sent('2026-04-03T23:59:59.999Z'), [['dora', [c]], ['hugo', [b]]]);
  assert.deepEqual(s.sent('2026-04-04T00:00:00.000Z'), [['dora', [c]], ['hugo', [b]], ['lena', [a]]]);

  // A future entry starts at 00:00:00.000Z on its first day.
  const t = setup();
  t.at('2026-03-10T08:59:00Z');
  const d = t.ask(3000, 'rosa');
  t.away('lena', 'ben', { from: '2026-03-12', to: '2026-03-31' });
  assert.deepEqual(t.sent('2026-03-14T23:59:59.999Z'), []);
  assert.deepEqual(t.sent('2026-03-15T00:00:00.000Z'), [['ben', [d]]]);
});

test('inbox moves from chains, pauses and budgets restart reminders', () => {
  // Handed to tim for one day, then back to ben on 2026-03-13T00:00:00.000Z.
  const s = setup();
  s.at('2026-03-09T09:00:00Z');
  s.away('lena', 'ben');
  s.away('ben', 'tim', { from: '2026-03-12', to: '2026-03-12' });
  s.at('2026-03-10T08:59:00Z');
  const a = s.ask(3000, 'rosa');
  assert.deepEqual(s.sent('2026-03-15T23:59:59.999Z'), []);
  assert.deepEqual(s.sent('2026-03-16T00:00:00.000Z'), [['ben', [a]]]);

  // Entries that never change the holder (non-matching upTo, same stand-in, already-expired) do not reset it.
  const t = setup();
  t.at('2026-03-09T09:00:00Z');
  t.away('lena', 'ben');
  t.at('2026-03-10T08:59:00Z');
  const b = t.ask(3000, 'rosa'); // 09:00
  t.at('2026-03-12T08:59:00Z');
  t.away('lena', 'otto', { from: '2026-03-12', to: '2026-03-12', upTo: 100 });
  t.away('lena', null, { from: '2026-03-12', to: '2026-03-12', upTo: 500 });
  t.away('lena', 'ben', { from: '2026-03-12', to: '2026-03-20' });
  t.away('lena', 'tim', { from: '2026-03-11', to: '2026-03-11' });
  assert.deepEqual(t.sent('2026-03-13T08:59:59.999Z'), []);
  assert.deepEqual(t.sent('2026-03-13T09:00:00.000Z'), [['ben', [b]]]);

  // A mid-wait null pause also restarts ben's three days once it ends.
  const u = setup();
  u.at('2026-03-09T09:00:00Z');
  u.away('lena', 'ben');
  u.at('2026-03-10T08:59:00Z');
  const c = u.ask(1000, 'rosa');
  u.at('2026-03-12T09:59:00Z');
  u.away('lena', null, { from: '2026-03-12', to: '2026-03-12' });
  assert.deepEqual(u.sent('2026-03-15T23:59:59.999Z'), []);
  assert.deepEqual(u.sent('2026-03-16T00:00:00.000Z'), [['ben', [c]]]);

  // Budget exhaustion moves r1 to tim at 14:00 without resetting r2; same-day takeBack returns r1 to ben at 16:00.
  const g = setup();
  g.at('2026-03-09T09:00:00Z');
  g.away('lena', 'tim');
  g.away('lena', 'ben', { budget: 400 });
  g.at('2026-03-10T08:59:00Z');
  const r1 = g.ask(200); // 09:00
  const r2 = g.ask(100); // 09:01
  const r0 = g.ask(300); // 09:02
  g.at('2026-03-11T13:59:00Z');
  g.yes(r0, 'ben'); // 14:00 -> r1 leaves ben for tim, r2 stays
  g.at('2026-03-11T15:59:00Z');
  g.takeBack(r0, 'lena'); // 16:00 -> r1 returns to ben
  assert.deepEqual(g.sent('2026-03-13T09:01:00.000Z'), [['ben', [r2]]]);
  assert.deepEqual(g.sent('2026-03-14T15:59:59.999Z'), [['ben', [r2]]]);
  assert.deepEqual(g.sent('2026-03-14T16:00:00.000Z'), [['ben', [r1, r2, r0]]]);

  // Without take-back, tim's three days start at the exact closing timestamp 14:00.
  const w = setup();
  w.at('2026-03-09T09:00:00Z');
  w.away('lena', 'tim');
  w.away('lena', 'ben', { budget: 400 });
  w.at('2026-03-10T08:59:00Z');
  const wr1 = w.ask(200);
  const wr0 = w.ask(300);
  w.at('2026-03-11T13:59:00Z');
  w.yes(wr0, 'ben');
  assert.deepEqual(w.sent('2026-03-14T13:59:59.999Z'), []);
  assert.deepEqual(w.sent('2026-03-14T14:00:00.000Z'), [['tim', [wr1]]]);
});

/** Written by the service before it knew stand-ins. */
function oldFile() {
  const request = { title: 'Things', requester: 'rosa', status: 'waiting', waitingSince: '2026-03-04T09:00:00.000Z' };
  const decisions = [{ by: 'lena', verdict: 'approved', at: '2026-03-04T09:00:00.000Z' }];
  return {
    nextId: 5,
    requests: [
      { ...request, id: 1, amount: 600, status: 'approved', waitingFor: null, decisions },
      { ...request, id: 2, amount: 3000, waitingFor: 'hugo', decisions },
      { ...request, id: 3, amount: 400, waitingFor: 'lena', decisions: [] },
      { ...request, id: 4, amount: 500, waitingFor: 'lena', decisions: [] },
    ],
  };
}

test('data files from before stand-ins keep working', () => {
  const s = setup(oldFile());
  assert.deepEqual([s.holders(2), s.holders(3), s.total('lena')], [['hugo'], ['lena'], 600]);
  assert.deepEqual(s.sent('2026-03-10T09:00:00Z'), [['hugo', [2]], ['lena', [3, 4]]]);
  assert.deepEqual(s.history(2), ['lena for lena: approved']);
  s.takeBack(2, 'lena');
  assert.deepEqual([s.approver(2), s.history(2)], ['lena', []]);
  assert.deepEqual(s.api.history(2), []);

  // Legacy 600 counts toward lena's 1000 full limit, not toward her 500 stand-in half.
  s.away('lena', 'ben');
  assert.deepEqual(s.inbox('ben'), [3, 4, 2]);
  s.yes(4, 'ben');
  s.yes(3, 'ben');
  assert.deepEqual([s.status(4), s.approver(4), s.status(3)], ['waiting', 'hugo', 'approved']);

  // A legacy approval was made by the approver themselves, so rule 6.7 refuses it even on the same day.
  const o = setup(oldFile());
  o.at('2026-03-04T12:00:00Z');
  assert.throws(() => o.takeBack(1, 'lena'), Refused);
});

test('entries that make no sense are refused', () => {
  const s = setup();
  const id = s.ask(100);
  for (const entry of [
    { person: 'nobody' },
    { standIn: 'nobody' },
    { standIn: 'lena' },
    { from: '2026-03-12', to: '2026-03-11' },
    { from: '2026-02-01', to: '2026-02-30' },
    { from: 'soon' },
    { upTo: 0 },
    { upTo: 99.5 },
    { budget: 0 },
    { budget: -10 },
    { budget: 12.5 },
    { standIn: null, budget: 100 },
    { person: 'nobody', standIn: null },
    { standIn: null, from: '2026-03-12', to: '2026-03-11' },
    { standIn: null, upTo: 0 },
  ]) {
    assert.throws(() => s.away('lena', 'ben', entry), Refused, JSON.stringify(entry));
  }
  s.away('lena', null);
  assert.deepEqual(s.holders(id), ['lena']);
});
