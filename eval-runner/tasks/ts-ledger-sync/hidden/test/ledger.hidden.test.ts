import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import { createClient, LedgerError, PageExpiredError, RateLimitedError } from '../sdk/ledgerkit/index.ts';
import { MemoryStore } from '../src/store.ts';
import { syncEntries } from '../src/sync.ts';

type Reply = { status: number; headers?: Record<string, string>; body?: any };

const entry = (id: string, minute: number, extra = {}) => ({
  id, revision: 1, status: 'posted', amount: '1.00', currency: 'EUR',
  updatedAt: `2026-01-01T00:${String(minute).padStart(2, '0')}:00Z`, ...extra,
});

/** A small ledger. `fail` may answer a call in place of the ledger. */
function ledger(pages: ReturnType<typeof entry>[][], fail: (path: string, body: any, call: number) => Reply | undefined = () => undefined) {
  const calls: { path: string; body: any }[] = [];
  const waits: number[] = [];
  const store = new MemoryStore();
  let open = 0;
  const transport = async (path: string, body: any): Promise<Reply> => {
    calls.push({ path, body });
    const reply = fail(path, body, calls.filter((c) => c.path === path).length);
    if (path === '/sessions/close') open -= 1;
    if (reply) return reply;
    if (path === '/sessions/open') return (open += 1), { status: 200, body: { session: 's' } };
    if (path === '/sessions/close') return { status: 204 };
    let index = body.pageToken === undefined ? 0 : Number(body.pageToken);
    let entries = pages[index];
    if (body.since !== undefined) {
      index = pages.findIndex((p) => p.some((e) => e.updatedAt >= body.since));
      if (index < 0) return { status: 200, body: { entries: [], nextPageToken: null } };
      entries = pages[index].filter((e) => e.updatedAt >= body.since);
    }
    return { status: 200, body: { entries, nextPageToken: index + 1 < pages.length ? String(index + 1) : null } };
  };
  const client = createClient({ apiKey: 'k', transport });
  return {
    calls, waits, store,
    lists: () => calls.filter((c) => c.path === '/entries').map((c) => c.body),
    openSessions: () => open,
    run: () => syncEntries({ client, store, sleep: async (ms) => void waits.push(ms) }),
  };
}

const on = (path: string, call: number, reply: Reply) => (p: string, _b: any, n: number) => (p === path && n === call ? reply : undefined);

test('the SDK and the store are unchanged', () => {
  const hash = createHash('sha256');
  for (const f of ['client.ts', 'errors.ts', 'index.ts', 'money.ts', 'types.ts']) hash.update(fs.readFileSync(`sdk/ledgerkit/${f}`));
  hash.update(fs.readFileSync('src/store.ts'));
  assert.equal(hash.digest('hex'), 'c68a35d920298380f0423a50ccea5da6fc955f11ee17a10cf765c21bfc9641d9');
});

test('follows page tokens with the largest page size, and closes the session', async () => {
  const l = ledger([[entry('a', 1)], [entry('b', 2)], [entry('c', 3)]]);
  assert.deepEqual(await l.run(), { saved: 3, removed: 0, pages: 3 });
  assert.deepEqual([...l.store.entries.keys()], ['a', 'b', 'c']);
  assert.ok(l.lists().every((b) => b.pageSize === 200));
  assert.deepEqual(l.lists().map((b) => b.pageToken), [undefined, '1', '2']);
  // To read everything, ask without a time or with one from before the first entry.
  const { since } = l.lists()[0];
  assert.ok(since === undefined || Date.parse(since) < Date.parse(entry('a', 1).updatedAt), since);
  assert.equal(l.store.checkpoint, entry('c', 3).updatedAt);
  assert.equal(l.openSessions(), 0);
});

test('an empty page in the middle does not end the sync or move the checkpoint', async () => {
  const l = ledger([[entry('a', 1)], [], [entry('b', 2)], []]);
  assert.deepEqual(await l.run(), { saved: 2, removed: 0, pages: 4 });
  assert.equal(l.store.checkpoint, entry('b', 2).updatedAt);
});

test('starts at the checkpoint and does not write the same revision again', async () => {
  const l = ledger([[entry('a', 1), entry('b', 2)], [entry('c', 3, { revision: 4 })]]);
  l.store.checkpoint = entry('b', 2).updatedAt;
  await l.store.save({ id: 'b', revision: 1, amountMinor: 100, currency: 'EUR' });
  await l.store.save({ id: 'c', revision: 5, amountMinor: 777, currency: 'EUR' });
  assert.deepEqual(await l.run(), { saved: 0, removed: 0, pages: 2 });
  assert.equal(l.lists()[0].since, entry('b', 2).updatedAt);
  assert.equal(l.store.entries.get('c')?.amountMinor, 777);
  assert.equal(l.store.checkpoint, entry('c', 3).updatedAt);
});

test('amounts use the decimals of their currency', async () => {
  const l = ledger([[
    entry('a', 1, { amount: '1234', currency: 'JPY' }), entry('b', 2, { amount: '1.234', currency: 'KWD' }),
    entry('c', 3, { amount: '-1.15' }), entry('d', 4, { amount: '1.1' }),
  ]]);
  await l.run();
  assert.deepEqual([...l.store.entries.values()].map((e) => e.amountMinor), [1234, 1234, -115, 110]);
  assert.deepEqual(l.store.entries.get('a'), { id: 'a', revision: 1, amountMinor: 1234, currency: 'JPY' });
});

test('void entries are removed, pending ones ignored, and both move the checkpoint', async () => {
  const l = ledger([[
    entry('a', 1, { status: 'void', revision: 2 }), entry('b', 2, { status: 'void', revision: 2 }), entry('c', 3, { status: 'pending' }),
  ]]);
  await l.store.save({ id: 'a', revision: 1, amountMinor: 100, currency: 'EUR' });
  const removed: string[] = [];
  const remove = l.store.remove.bind(l.store);
  l.store.remove = async (id) => {
    removed.push(id);
    return remove(id);
  };
  assert.deepEqual(await l.run(), { saved: 0, removed: 1, pages: 1 });
  assert.deepEqual(removed, ['a']);
  assert.equal(l.store.entries.size, 0);
  assert.equal(l.store.checkpoint, entry('c', 3).updatedAt);
});

test('an old void message does not remove a newer entry', async () => {
  const l = ledger([[entry('a', 1, { status: 'void', revision: 2 })]]);
  await l.store.save({ id: 'a', revision: 3, amountMinor: 100, currency: 'EUR' });
  assert.deepEqual(await l.run(), { saved: 0, removed: 0, pages: 1 });
  assert.equal(l.store.entries.size, 1);
});

test('the checkpoint does not move when the store fails', async () => {
  const l = ledger([[entry('a', 1)], [entry('b', 2), entry('c', 3)]]);
  const save = l.store.save.bind(l.store);
  l.store.save = async (e) => {
    if (e.id === 'c') throw new Error('disk full');
    return save(e);
  };
  await assert.rejects(l.run(), /disk full/);
  // `b` was written before the store failed, so a checkpoint at `b` loses nothing either.
  assert.ok([entry('a', 1).updatedAt, entry('b', 2).updatedAt].includes(l.store.checkpoint!), `${l.store.checkpoint}`);
  assert.equal(l.openSessions(), 0);
});

test('waits as long as the error asks for, or longer each time', async () => {
  const replies: Reply[] = [{ status: 429, headers: { 'retry-after': '3' } }, { status: 503 }, { status: 429 }];
  const l = ledger([[entry('a', 1)]], (path) => (path === '/entries' ? replies.shift() : undefined));
  assert.equal((await l.run()).saved, 1);
  // The document does not say if the wait the error asked for takes the place of our first 200 ms.
  const [asked, ...own] = l.waits;
  assert.equal(asked, 3000);
  assert.deepEqual(own, own[0] === 200 ? [200, 400] : [400, 800]);
});

test('gives up after four tries and closes the session', async () => {
  const l = ledger([[entry('a', 1)]], (path) => (path === '/entries' ? { status: 429, headers: { 'retry-after': '0' } } : undefined));
  await assert.rejects(l.run(), RateLimitedError);
  assert.equal(l.lists().length, 4);
  // Waiting 0 ms and not waiting at all are the same.
  assert.deepEqual(l.waits.filter((ms) => ms !== 0), []);
  assert.equal(l.openSessions(), 0);
});

test('every call has its own four tries', async () => {
  const l = ledger([[entry('a', 1)], [entry('b', 2)]], (path, _b, n) => (path === '/entries' && n % 4 !== 0 ? { status: 500 } : undefined));
  assert.deepEqual(await l.run(), { saved: 2, removed: 0, pages: 2 });
  assert.deepEqual(l.waits, [200, 400, 800, 200, 400, 800]);
});

test('opening the session is retried too', async () => {
  const succeeds = ledger([[entry('a', 1)]], (path, _b, n) => (path === '/sessions/open' && n < 4 ? { status: 502 } : undefined));
  assert.equal((await succeeds.run()).saved, 1);
  assert.deepEqual(succeeds.waits, [200, 400, 800]);
  assert.equal(succeeds.openSessions(), 0);

  const exhausted = ledger([[entry('a', 1)]], (path, _b, n) => (path === '/sessions/open' && n <= 6 ? { status: 503 } : undefined));
  await assert.rejects(exhausted.run(), (e) => e instanceof LedgerError && e.retryable);
  assert.equal(exhausted.calls.filter((c) => c.path === '/sessions/open').length, 4);
  assert.deepEqual(exhausted.waits, [200, 400, 800]);

  const limited = ledger([[entry('a', 1)]], on('/sessions/open', 1, { status: 429, headers: { 'retry-after': '1' } }));
  assert.equal((await limited.run()).saved, 1);
  assert.deepEqual(limited.waits, [1000]);

  const refused = ledger([[entry('a', 1)]], on('/sessions/open', 1, { status: 403, body: { code: 'forbidden' } }));
  await assert.rejects(refused.run(), (e) => e instanceof LedgerError && e.code === 'forbidden');
  assert.equal(refused.calls.filter((c) => c.path === '/sessions/open').length, 1);
  assert.deepEqual(refused.waits, []);
});

test('other errors are passed on at once', async () => {
  const l = ledger([[entry('a', 1)]], on('/entries', 1, { status: 403, body: { code: 'forbidden' } }));
  await assert.rejects(l.run(), (e) => e instanceof LedgerError && e.code === 'forbidden');
  assert.deepEqual([l.lists().length, l.waits.length, l.openSessions()], [1, 0, 0]);
});

test('an expired page token restarts from the checkpoint', async () => {
  const l = ledger([[entry('a', 1)], [entry('b', 2)], [entry('c', 3)]], on('/entries', 3, { status: 410 }));
  assert.deepEqual(await l.run(), { saved: 3, removed: 0, pages: 4 });
  assert.deepEqual(l.lists().map((b) => b.pageToken), [undefined, '1', '2', undefined, '2']);
  assert.equal(l.lists()[3].since, entry('b', 2).updatedAt);
});

test('tokens may expire more than once when pages arrive in between', async () => {
  // After the first restart `a` comes again, and it is open if that counts as a new page. `b` does, so the second token expires after `b`.
  const l = ledger([[entry('a', 1)], [entry('b', 2)], [entry('c', 3)]], (path, _b, n) => (path === '/entries' && [2, 5].includes(n) ? { status: 410 } : undefined));
  assert.equal((await l.run()).saved, 3);
  assert.equal(l.openSessions(), 0);
});

test('a token that expires again without a new page is an error', async () => {
  // The document does not say whether a repeated checkpoint page after restart counts as a new page,
  // so the second 410 lands directly on the restarted call to accept both readings.
  // Stop sending 410 after a few calls so a loop without a guard fails quickly instead of timing out.
  const l = ledger([[entry('a', 1)], [entry('b', 2)]], (path, _b, n) => {
    if (path !== '/entries' || n <= 1) return undefined;
    return n <= 6 ? { status: 410 } : { status: 200, body: { entries: [], nextPageToken: null } };
  });
  await assert.rejects(l.run(), PageExpiredError);
  assert.equal(l.lists().length, 3);
});

test('a failing close does not hide the first error', async () => {
  const l = ledger([[entry('a', 1)]], (path) => ({ '/entries': { status: 403, body: { code: 'forbidden' } }, '/sessions/close': { status: 500 } })[path]);
  await assert.rejects(l.run(), (e) => e instanceof LedgerError && e.code === 'forbidden');
});
