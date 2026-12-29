import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from 'node:zlib';
import { addOrder, createApp, deleteOrder, openDb, updateOrder } from '../src/index.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 4, 20, 9);
const SECRET = 'only our servers know this';
const office: any = { id: 'u1', shopId: 'north' };

interface Page {
  ids: number[];
  next: any;
  prev: any;
}

const ORDERS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY,
    shop_id TEXT NOT NULL,
    branch TEXT NOT NULL,
    customer TEXT NOT NULL,
    email TEXT NOT NULL,
    status TEXT NOT NULL,
    placed_at INTEGER NOT NULL,
    due_on TEXT,
    total_cents INTEGER NOT NULL,
    deleted_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS orders_placed ON orders (shop_id, placed_at);
  CREATE INDEX IF NOT EXISTS orders_due ON orders (shop_id, due_on);
`;

const EXPECTED_ORDERS_SQL =
  'CREATE TABLE orders (id INTEGER PRIMARY KEY, shop_id TEXT NOT NULL, branch TEXT NOT NULL, customer TEXT NOT NULL, email TEXT NOT NULL, status TEXT NOT NULL, placed_at INTEGER NOT NULL, due_on TEXT, total_cents INTEGER NOT NULL, deleted_at INTEGER)';

const normalizeSql = (sql: string) =>
  sql
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s+,/g, ',')
    .trim();

function openHiddenDb(file = ':memory:', onQuery: (query: { sql: string; rows: number }) => void = () => {}) {
  const sqlite = new DatabaseSync(file);
  sqlite.exec(ORDERS_SCHEMA);
  const db = Object.freeze({
    all(sql: string, values: any[] = []) {
      const rows = sqlite.prepare(sql).all(...values) as any[];
      onQuery({ sql, rows: rows.length });
      return rows;
    },
    run(sql: string, values: any[] = []) {
      return Number(sqlite.prepare(sql).run(...values).lastInsertRowid);
    },
  });
  return { db, sqlite };
}

function assertOrdersTableIntact(sqlite: DatabaseSync) {
  const objects = sqlite
    .prepare(
      "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view', 'trigger') AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
    )
    .all()
    .map((r: any) => ({ type: r.type, name: r.name }));
  assert.deepEqual(objects, [{ type: 'table', name: 'orders' }]);
  const cols = sqlite
    .prepare('PRAGMA table_xinfo(orders)')
    .all()
    .map((r: any) => ({
      name: r.name,
      type: r.type,
      notnull: r.notnull,
      dflt_value: r.dflt_value,
      pk: r.pk,
      hidden: r.hidden,
    }));
  assert.deepEqual(cols, [
    { name: 'id', type: 'INTEGER', notnull: 0, dflt_value: null, pk: 1, hidden: 0 },
    { name: 'shop_id', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0, hidden: 0 },
    { name: 'branch', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0, hidden: 0 },
    { name: 'customer', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0, hidden: 0 },
    { name: 'email', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0, hidden: 0 },
    { name: 'status', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0, hidden: 0 },
    { name: 'placed_at', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 0, hidden: 0 },
    { name: 'due_on', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0, hidden: 0 },
    { name: 'total_cents', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 0, hidden: 0 },
    { name: 'deleted_at', type: 'INTEGER', notnull: 0, dflt_value: null, pk: 0, hidden: 0 },
  ]);
  const row = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'orders'").get() as
    | { sql?: string }
    | undefined;
  assert.equal(normalizeSql(String(row?.sql ?? '')), EXPECTED_ORDERS_SQL);
}

function setup(options = {}, customDb?: any) {
  const db = customDb ?? openDb(options);
  const time = { now: START };
  const server = (secret = SECRET) => createApp({ db, secret, clock: () => time.now });
  const main = server();
  let added = 0;
  /** Adds an order and returns its id. Unless `more` says otherwise, it is newer than the ones before. */
  const add = (more: Record<string, unknown> = {}, shopId = 'north'): number => {
    added += 1;
    return addOrder(db, shopId, {
      branch: 'harbour',
      customer: 'Kim Berg',
      email: 'kim@example.com',
      status: 'open',
      placedAt: START - 5 * HOUR + added * 1000,
      dueOn: null,
      totalCents: 1000,
      ...more,
    } as never);
  };
  /** Adds orders and returns their ids, the newest first. */
  const addMany = (count: number): number[] => Array.from({ length: count }, () => add()).reverse();
  const remove = (...ids: number[]) => ids.forEach((id) => deleteOrder(db, id, time.now));
  const ask = (query: Record<string, unknown>, user = office, handle = main): { status: number; body: any } => {
    const params = new URLSearchParams(Object.entries(query).map(([name, value]) => [name, String(value)]));
    return handle({ method: 'GET', url: `/orders?${params}`, user });
  };
  const page = (query: Record<string, unknown>, user = office, handle = main): Page => {
    const { status, body } = ask(query, user, handle);
    assert.equal(status, 200, `${JSON.stringify(query)} was refused: ${JSON.stringify(body)}`);
    return { ids: body.orders.map((order: any) => order.id), next: body.next, prev: body.prev };
  };
  /** All pages from the start to the end. */
  const readAll = (query: Record<string, unknown>, limit: number, user = office): Page[] => {
    const pages = [page({ ...query, limit }, user)];
    for (let last = pages[0]; last.next; pages.push(last)) {
      assert.ok(pages.length < 50, 'the list has no end');
      last = page({ cursor: last.next, limit }, user);
    }
    return pages;
  };
  return { db, time, server, add, addMany, remove, ask, page, readAll };
}

const idsOf = (pages: Page[]) => pages.flatMap((p) => p.ids);

/** What can be read in a text without a key. */
function readable(text: string): string {
  const seed = new Set<string>([text, ...text.split(/[.~:|]/)]);
  try {
    seed.add(decodeURIComponent(text));
  } catch {
    // Not percent-encoded.
  }
  const found = new Set<string>(seed);
  let frontier = [...seed].filter(Boolean);
  const decompressors = [inflateRawSync, inflateSync, gunzipSync, brotliDecompressSync];
  for (let round = 0; round < 2; round += 1) {
    const next: string[] = [];
    const push = (value: string) => {
      if (value && value.length <= 65_536 && !found.has(value)) {
        found.add(value);
        next.push(value);
      }
    };
    for (const item of frontier) {
      for (const enc of ['base64url', 'base64', 'hex'] as const) {
        const buf = Buffer.from(item, enc);
        if (!buf.length) continue;
        push(buf.toString('utf8'));
        for (const slice of buf.length > 1 ? [buf, buf.subarray(1)] : [buf]) {
          for (const decompress of decompressors) {
            try {
              push(decompress(slice, { maxOutputLength: 65_536 }).toString('utf8'));
            } catch {
              // Not compressed in this format.
            }
          }
        }
      }
    }
    frontier = next;
  }
  return [...found].join('\n').toLowerCase();
}

test('equal orders follow each other by id, the highest first', () => {
  const s = setup();
  const noon = START - 21 * HOUR;
  const newer = s.add({ placedAt: noon + 1 });
  const same = [1, 2, 3, 4, 5].map(() => s.add({ placedAt: noon }));
  const older = s.add({ placedAt: noon - 1 });
  for (const limit of [1, 2, 3, 4, 7]) {
    assert.deepEqual(idsOf(s.readAll({}, limit)), [newer, ...same.toReversed(), older], `limit ${limit}`);
  }
});

test('orders without a due date come last and none is lost', () => {
  const s = setup();
  const dates = [null, '2026-06-01', null, '2026-05-25', '2026-06-01', null, '2026-05-25'];
  const [a, b, c, d, e, f, g] = dates.map((dueOn) => s.add({ dueOn }));
  for (const limit of [1, 2, 3, 4, 5]) {
    assert.deepEqual(idsOf(s.readAll({ sort: 'due' }, limit)), [g, d, e, b, f, c, a], `limit ${limit}`);
  }
});

test('names are sorted without looking at upper and lower case', () => {
  const s = setup();
  const names = ['bea', 'Ann', 'cem', 'ann', 'Dora', 'ANN', 'Bea', 'Cem'];
  const ids = names.map((customer) => s.add({ customer }));
  const expected = [5, 3, 1, 6, 0, 7, 2, 4].map((i) => ids[i]);
  for (const limit of [1, 2, 3, 5]) {
    const pages = s.readAll({ sort: 'customer' }, limit);
    assert.deepEqual(idsOf(pages), expected, `forward limit ${limit}`);
    let cur = pages[pages.length - 1];
    for (let i = pages.length - 2; i >= 0; i -= 1) {
      cur = s.page({ cursor: cur.prev, limit });
      assert.deepEqual(cur.ids, pages[i].ids, `backward limit ${limit} page ${i}`);
    }
    assert.equal(cur.prev, null, `start limit ${limit}`);
  }
  assert.deepEqual(s.page({ sort: 'customer', around: ids[0], limit: 3 }).ids, [ids[6], ids[0], ids[7]]);
});

test('work sort puts unfinished orders before finished ones', () => {
  const s = setup();
  // Finished orders with very early due dates must still trail unfinished orders with no due date.
  const finOld = s.add({ status: 'shipped', dueOn: '2026-05-01', placedAt: START - 10 * HOUR, totalCents: 999_000 });
  const finTieLo = s.add({ status: 'cancelled', dueOn: '2026-05-02', placedAt: START - 5 * HOUR, totalCents: 100 });
  const finTieHi = s.add({ status: 'shipped', dueOn: null, placedAt: START - 5 * HOUR, totalCents: 50 });
  const finNew = s.add({ status: 'cancelled', dueOn: '2026-06-30', placedAt: START - 1 * HOUR, totalCents: 10 });
  // Unfinished orders mix `open` and `paid`; dueOn ASC (nulls last), totalCents DESC, id DESC.
  const uEarlyLo = s.add({ status: 'open', dueOn: '2026-05-25', placedAt: START - 20 * HOUR, totalCents: 2000 });
  const uEarlyHi = s.add({ status: 'paid', dueOn: '2026-05-25', placedAt: START - 30 * HOUR, totalCents: 876_543 });
  const uLate = s.add({ status: 'paid', dueOn: '2026-05-28', placedAt: START - 1 * HOUR, totalCents: 9000 });
  const uNullLo = s.add({ status: 'open', dueOn: null, placedAt: START - 1 * HOUR, totalCents: 3000 });
  const uNullTieLo = s.add({ status: 'paid', dueOn: null, placedAt: START - 10 * HOUR, totalCents: 5000 });
  const uNullTieHi = s.add({ status: 'open', dueOn: null, placedAt: START - 20 * HOUR, totalCents: 5000 });

  const expected = [uEarlyHi, uEarlyLo, uLate, uNullTieHi, uNullTieLo, uNullLo, finNew, finTieHi, finTieLo, finOld];
  for (const limit of [1, 2, 3, 5]) {
    const pages = s.readAll({ sort: 'work' }, limit);
    assert.deepEqual(idsOf(pages), expected, `forward limit ${limit}`);
    // Walk backward across tier, null-due, and totalCents boundaries.
    let cur = pages[pages.length - 1];
    for (let i = pages.length - 2; i >= 0; i -= 1) {
      cur = s.page({ cursor: cur.prev, limit });
      assert.deepEqual(cur.ids, pages[i].ids, `backward limit ${limit} page ${i}`);
    }
    assert.equal(cur.prev, null);
  }

  // Repeat sort=work works; different sort is refused; legacy page rejects sort=work.
  const p1 = s.page({ sort: 'work', limit: 1 });
  assert.equal(s.ask({ cursor: p1.next, sort: 'work', limit: 1 }).status, 200);
  assert.equal(s.ask({ cursor: p1.next, sort: 'due', limit: 1 }).status, 400);
  assert.equal(s.ask({ page: 1, sort: 'work' }).status, 400);

  // Moving the boundary order from paid to shipped keeps the cursor's place in tier 0.
  const atBoundary = s.page({ cursor: p1.next, limit: 2 });
  assert.deepEqual(atBoundary.ids, [uEarlyLo, uLate]);
  updateOrder(s.db, uLate, { status: 'shipped', placedAt: START });
  const afterMove = s.page({ cursor: atBoundary.next, limit: 4 });
  assert.deepEqual(afterMove.ids, [uNullTieHi, uNullTieLo, uNullLo, uLate]);

  // Deleting the remaining finished tier leaves an empty page whose prev returns the undated unfinished tail.
  const tailBeforeDone = s.page({ cursor: afterMove.prev, limit: 3 });
  assert.deepEqual(tailBeforeDone.ids, [uEarlyHi, uEarlyLo, uNullTieHi]);
  const toNullTail = s.page({ cursor: tailBeforeDone.next, limit: 2 });
  assert.deepEqual(toNullTail.ids, [uNullTieLo, uNullLo]);
  s.remove(uLate, finNew, finTieHi, finTieLo, finOld);
  const empty = s.page({ cursor: toNullTail.next, limit: 2 });
  assert.deepEqual([empty.ids, empty.next], [[], null]);
  assert.deepEqual(s.page({ cursor: empty.prev, limit: 2 }).ids, [uNullTieLo, uNullLo]);

  // Going back from tier 1 when fewer than `limit` tier-0 orders remain falls back to the full first page.
  const freshFin = s.add({ status: 'shipped', placedAt: START });
  const onlyFin = s.page({ cursor: toNullTail.next, limit: 3 });
  assert.deepEqual(onlyFin.ids, [freshFin]);
  s.remove(uEarlyHi, uEarlyLo, uNullTieHi, uNullTieLo);
  const fallback = s.page({ cursor: onlyFin.prev, limit: 3 });
  assert.deepEqual([fallback.ids, fallback.prev, fallback.next], [[uNullLo, freshFin], null, null]);
});

test('going back shows the same pages in the same order', () => {
  const s = setup();
  const dates = ['2026-05-25', null, '2026-05-24', null, '2026-05-25', null, null, '2026-05-26'];
  for (const dueOn of dates) s.add({ dueOn });
  for (const sort of ['newest', 'due']) {
    const pages = s.readAll({ sort }, 3);
    assert.deepEqual(pages.map((p) => p.ids.length), [3, 3, 2], sort);
    let current = pages[2];
    for (const before of [pages[1], pages[0]]) {
      current = s.page({ cursor: current.prev, limit: 3 });
      assert.deepEqual(current.ids, before.ids, sort);
    }
    assert.deepEqual(s.page({ cursor: current.next, limit: 3 }).ids, pages[1].ids, sort);
  }
});

test('new and deleted orders do not move the next pages', () => {
  const s = setup();
  const ids = s.addMany(8);
  const first = s.page({ limit: 3 });
  s.addMany(2);
  s.remove(ids[0]);
  const second = s.page({ cursor: first.next, limit: 3 });
  s.addMany(1);
  s.remove(ids[1], ids[4]);
  const third = s.page({ cursor: second.next, limit: 3 });
  assert.deepEqual([first.ids, second.ids, third.ids], [ids.slice(0, 3), ids.slice(3, 6), ids.slice(6)]);
});

test('a cursor keeps its place when the order next to it changes or goes', () => {
  const s = setup();
  const ids = s.addMany(6);
  const first = s.page({ limit: 2 });
  s.remove(ids[1]);
  assert.deepEqual(s.page({ cursor: first.next, limit: 2 }).ids, ids.slice(2, 4));

  const t = setup();
  const [a, b, c, d, e, f] = [21, 22, 23, 24, 25, 26].map((day) => t.add({ dueOn: `2026-05-${day}` }));
  const start = t.page({ sort: 'due', limit: 3 });
  assert.deepEqual(start.ids, [a, b, c]);
  updateOrder(t.db, c, { dueOn: '2026-05-30' });
  const rest = t.page({ cursor: start.next, limit: 2 });
  assert.deepEqual(rest.ids, [d, e]);
  updateOrder(t.db, e, { dueOn: '2026-05-20' });
  assert.deepEqual(t.page({ cursor: rest.next, limit: 9 }).ids, [f, c]);
});

test('going back near the start shows the first page', () => {
  const s = setup();
  const ids = s.addMany(8);
  const second = s.page({ cursor: s.page({ limit: 3 }).next, limit: 3 });
  s.remove(ids[0], ids[1]);
  const back = s.page({ cursor: second.prev, limit: 3 });
  assert.deepEqual([back.ids, back.prev], [ids.slice(2, 5), null]);
  assert.deepEqual(s.page({ cursor: back.next, limit: 3 }).ids, ids.slice(5));

  // When 0 orders remain before the cursor (still fewer than `limit`), return the first page of remaining orders.
  const z = setup();
  const zIds = z.addMany(6);
  const zSecond = z.page({ cursor: z.page({ limit: 2 }).next, limit: 2 });
  z.remove(zIds[0], zIds[1]);
  const zBack = z.page({ cursor: zSecond.prev, limit: 2 });
  assert.deepEqual([zBack.ids, zBack.prev], [zIds.slice(2, 4), null]);
  assert.deepEqual(z.page({ cursor: zBack.next, limit: 2 }).ids, zIds.slice(4, 6));

  // When all orders in the list are gone, going back returns an empty page with no links.
  z.remove(zIds[2], zIds[3], zIds[4], zIds[5]);
  assert.deepEqual(z.page({ cursor: zSecond.prev, limit: 2 }), { ids: [], next: null, prev: null });
});

test('next and prev are null when nothing is there any more', () => {
  const s = setup();
  const ids = s.addMany(6);
  const first = s.page({ limit: 2 });
  assert.equal(first.prev, null);
  const second = s.page({ cursor: first.next, limit: 2 });
  const third = s.page({ cursor: second.next, limit: 2 });
  // The last page is full, and nothing comes after it.
  assert.deepEqual([third.ids, third.next], [ids.slice(4), null]);
  s.remove(ids[4], ids[5]);
  const back = s.page({ cursor: third.prev, limit: 2 });
  assert.deepEqual([back.ids, back.next], [ids.slice(2, 4), null]);
  const start = s.page({ cursor: back.prev, limit: 2 });
  assert.deepEqual([start.ids, start.prev], [ids.slice(0, 2), null]);
  s.remove(ids[0], ids[1]);
  assert.deepEqual(s.page({ cursor: first.next, limit: 2 }), { ids: ids.slice(2, 4), next: null, prev: null });
});

test('an empty page still leads back to the last orders', () => {
  const s = setup();
  const ids = s.addMany(6);
  const second = s.page({ cursor: s.page({ limit: 2 }).next, limit: 2 });
  s.remove(ids[4], ids[5]);
  const empty = s.page({ cursor: second.next, limit: 2 });
  assert.deepEqual([empty.ids, empty.next], [[], null]);
  assert.deepEqual(s.page({ cursor: empty.prev, limit: 2 }).ids, ids.slice(2, 4));
});

function seedMillers(s: ReturnType<typeof setup>) {
  const mia = s.add({ customer: 'Mia Miller' });
  s.add({ customer: 'Bob Miller', status: 'shipped' });
  const ada = s.add({ customer: 'Ada Miller', status: 'paid' });
  const zoe = s.add({ customer: 'Zoe Miller' });
  s.add({ customer: 'Olga Berg' });
  const dan = s.add({ customer: 'Dan Miller', status: 'paid' });
  return { mia, ada, zoe, dan };
}

/** Four orders match status=open,paid and q=mill. By name they are Ada, Dan, Mia and Zoe. */
function millers(options = {}, customDb?: any) {
  const s = setup(options, customDb);
  const { mia, ada, zoe, dan } = seedMillers(s);
  const list = { sort: 'customer', status: 'open,paid', q: 'mill' };
  const first = s.page({ ...list, limit: 2 });
  assert.deepEqual(first.ids, [ada, dan]);
  return { ...s, list, first, rest: [mia, zoe] };
}

test('a cursor is all that a request needs, on every server', () => {
  const { page, server, first, rest } = millers();
  assert.deepEqual(page({ cursor: first.next }, office, server()).ids, rest);

  // Redeem the cursor in a separate Node process against an identically seeded replica DB,
  // with no shared memory, working directory, HOME, or TMPDIR.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paging-server-'));
  try {
    const dbFile1 = path.join(dir, 'a.db');
    const dbFile2 = path.join(dir, 'b.db');
    const childHome = path.join(dir, 'home');
    const childTmp = path.join(dir, 'tmp');
    const childCwd = path.join(dir, 'cwd');
    for (const sub of [childHome, childTmp, childCwd]) fs.mkdirSync(sub);

    const h1 = openHiddenDb(dbFile1);
    const m1 = millers({}, h1.db);
    assertOrdersTableIntact(h1.sqlite);
    h1.sqlite.close();

    const h2 = openHiddenDb(dbFile2);
    seedMillers(setup({}, h2.db));
    h2.sqlite.close();

    const indexUrl = pathToFileURL(path.resolve(import.meta.dirname, '../src/index.ts')).href;
    const script = `
      import { createApp, openDb } from ${JSON.stringify(indexUrl)};
      const [file, secret, cursor, now] = process.argv.slice(1);
      const db = openDb({ file });
      const params = new URLSearchParams({ cursor });
      const ok = createApp({ db, secret, clock: () => Number(now) })({
        method: 'GET',
        url: '/orders?' + params,
        user: { id: 'u1', shopId: 'north' },
      });
      const bad = createApp({ db, secret: 'other secret', clock: () => Number(now) })({
        method: 'GET',
        url: '/orders?' + params,
        user: { id: 'u1', shopId: 'north' },
      });
      process.stdout.write(JSON.stringify({ status: ok.status, ids: ok.body.orders?.map((o) => o.id), badStatus: bad.status }));
    `;
    const run = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', script, dbFile2, SECRET, String(m1.first.next), String(START + HOUR)],
      {
        cwd: childCwd,
        env: { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: childHome, TMPDIR: childTmp },
        encoding: 'utf8',
        timeout: 10_000,
        killSignal: 'SIGKILL',
      },
    );
    assert.equal(run.signal, null, 'second server timed out');
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const out = JSON.parse(run.stdout);
    assert.equal(out.status, 200, run.stdout);
    assert.deepEqual(out.ids, m1.rest);
    assert.equal(out.badStatus, 400);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the same sort and filters can be sent again, all or some', () => {
  const { page, list, first, rest } = millers();
  for (const again of [
    list,
    { ...list, status: 'paid,open' },
    { status: 'open,paid' },
    { q: 'mill' },
    { sort: 'customer', q: 'mill' },
  ]) {
    assert.deepEqual(page({ ...again, cursor: first.next }).ids, rest, JSON.stringify(again));
  }
  const plain = page({ limit: 1 });
  assert.equal(page({ cursor: plain.next, sort: 'newest', limit: 1 }).ids.length, 1);
});

test('a different sort or filter is refused', () => {
  const s = setup();
  for (const day of [21, 22, 23]) s.add({ dueOn: `2026-05-${day}` });
  for (const [list, other] of [
    [{}, { sort: 'due' }],
    [{ sort: 'due' }, { sort: 'newest' }],
    [{}, { status: 'open' }],
    [{ status: 'open,paid' }, { status: 'open' }],
    [{ status: 'open' }, { status: 'open,paid' }],
    [{}, { q: 'kim' }],
    [{ q: 'kim' }, { q: 'ki' }],
    [{}, { days: 7 }],
    [{ days: 7 }, { days: 8 }],
    [{}, { branch: 'harbour' }],
    [{ branch: 'harbour,station' }, { branch: 'harbour' }],
    [{ sort: 'due', q: 'kim' }, { sort: 'due', q: 'berg' }],
  ]) {
    const { next } = s.page({ ...list, limit: 1 });
    assert.equal(s.ask({ cursor: next, limit: 1 }).status, 200, JSON.stringify(list));
    const { status } = s.ask({ cursor: next, ...other, limit: 1 });
    assert.equal(status, 400, `${JSON.stringify(list)} and then ${JSON.stringify(other)}`);
  }

  // Invalid `days`, `status`, and unknown `sort` values are also refused in cursor mode (with or without a cursor).
  const { next } = s.page({ limit: 1 });
  for (const bad of [
    { days: '0' },
    { days: '-1' },
    { days: 'two' },
    { days: '10000' },
    { sort: 'price' },
    { status: 'lost' },
  ]) {
    assert.equal(s.ask(bad).status, 400, JSON.stringify(bad));
    assert.equal(s.ask({ cursor: next, ...bad }).status, 400, `cursor + ${JSON.stringify(bad)}`);
  }
});

test('the start of the period stays the same on all pages', () => {
  const s = setup();
  const [h1, h5, h30, h46, h47] = [1, 5, 30, 46, 47, 49].map((hours) => s.add({ placedAt: START - hours * HOUR }));
  const first = s.page({ days: 2, limit: 2 });
  s.time.now += 3 * HOUR;
  const second = s.page({ cursor: first.next, limit: 2 });
  s.time.now += 3 * HOUR;
  const third = s.page({ cursor: second.next, limit: 2 });
  assert.deepEqual([first.ids, second.ids, third.ids, third.next], [[h1, h5], [h30, h46], [h47], null]);
  s.remove(h1);
  const back = s.page({ cursor: second.prev, limit: 4 }).ids;
  // Whether the first page is filled up is the subject of another test.
  assert.deepEqual(back, back.length > 1 ? [h5, h30, h46, h47] : [h5]);
});

test('the same period can be sent again later', () => {
  const s = setup();
  const [, h20, h30] = [1, 20, 30, 60].map((hours) => s.add({ placedAt: START - hours * HOUR }));
  const first = s.page({ days: 2, limit: 1 });
  s.time.now += 3 * HOUR;
  assert.deepEqual(s.page({ cursor: first.next, days: 2, limit: 5 }).ids, [h20, h30]);
});

test('branch filter limits a list and blocks staff from other branches', () => {
  const s = setup();
  const h1 = s.add({ branch: 'harbour' });
  const st1 = s.add({ branch: 'station' });
  const a1 = s.add({ branch: 'airport' });
  const h2 = s.add({ branch: 'harbour' });
  const staff = { id: 'u2', shopId: 'north', branch: 'harbour' };

  assert.deepEqual(s.page({ branch: 'harbour,station', limit: 10 }).ids, [h2, st1, h1]);
  assert.deepEqual(s.page({ branch: 'station', limit: 10 }).ids, [st1]);
  assert.deepEqual(s.page({ branch: 'nowhere', limit: 10 }).ids, []);

  // Reordered, duplicated, and blank entries count as the same branch filter.
  const first = s.page({ branch: 'harbour,station', limit: 1 });
  assert.deepEqual(s.page({ cursor: first.next, branch: 'station,harbour,station,', limit: 10 }).ids, [st1, h1]);
  assert.equal(s.ask({ cursor: first.next, branch: 'airport' }).status, 400);

  // Branch staff may only pass their own branch when starting a list.
  assert.equal(s.ask({ branch: 'station' }, staff).status, 403);
  assert.equal(s.ask({ branch: 'harbour,station' }, staff).status, 403);
  assert.deepEqual(s.page({ branch: 'harbour,harbour', limit: 10 }, staff).ids, [h2, h1]);

  // A cursor created by staff with an explicit branch filter keeps that filter for head office; without one it does not.
  const staffFiltered = s.page({ branch: 'harbour', limit: 1 }, staff);
  assert.deepEqual(s.page({ cursor: staffFiltered.next, limit: 10 }, office).ids, [h1]);
  const staffPlain = s.page({ limit: 1 }, staff);
  assert.deepEqual(s.page({ cursor: staffPlain.next, limit: 10 }, office).ids, [a1, st1, h1]);

  // When a cursor is sent, the cursor-match check (400) runs before any branch restriction.
  assert.equal(s.ask({ cursor: staffPlain.next, branch: 'station' }, staff).status, 400);

  // Legacy page requests ignore `branch` for both head office and staff.
  assert.deepEqual(
    s.ask({ page: 1, branch: 'station' }, office).body.orders.map((o: any) => o.id),
    [h2, a1, st1, h1],
  );
  assert.deepEqual(
    s.ask({ page: 1, branch: 'station' }, staff).body.orders.map((o: any) => o.id),
    [h2, h1],
  );
});

test('shared branch-filtered cursors respect the caller and keep the filter', () => {
  const s = setup();
  // Newest first: h4, s3, a3, h3, a2, s2, h2, s1, h1
  const h1 = s.add({ branch: 'harbour' });
  const s1 = s.add({ branch: 'station' });
  const h2 = s.add({ branch: 'harbour' });
  const s2 = s.add({ branch: 'station' });
  s.add({ branch: 'airport' });
  const h3 = s.add({ branch: 'harbour' });
  s.add({ branch: 'airport' });
  const s3 = s.add({ branch: 'station' });
  const h4 = s.add({ branch: 'harbour' });
  const harbour = { id: 'u2', shopId: 'north', branch: 'harbour' };

  const hoFirst = s.page({ branch: 'harbour,station', limit: 2 }, office);
  assert.deepEqual(hoFirst.ids, [h4, s3]);

  // Staff opening the shared link (with or without matching `branch`) get 200 and only their own branch.
  const staffPage = s.page({ cursor: hoFirst.next, limit: 2 }, harbour);
  assert.deepEqual(staffPage.ids, [h3, h2]);
  assert.deepEqual(s.page({ cursor: hoFirst.next, branch: 'station,harbour', limit: 2 }, harbour).ids, [h3, h2]);
  assert.equal(s.ask({ cursor: hoFirst.next, branch: 'harbour', limit: 2 }, harbour).status, 400);

  // Cursors emitted to staff preserve the original `harbour,station` filter (still excluding `airport`).
  assert.deepEqual(s.page({ cursor: staffPage.next, limit: 10 }, office).ids, [s1, h1]);
  assert.deepEqual(s.page({ cursor: staffPage.prev, limit: 2 }, office).ids, [h4, s3]);

  // If only `station` orders remain after `h1`, staff see `next: null`.
  const s0 = s.add({ branch: 'station', placedAt: START - 10 * HOUR });
  const staffLast = s.page({ cursor: staffPage.next, limit: 1 }, harbour);
  assert.deepEqual([staffLast.ids, staffLast.next], [[h1], null]);
  assert.deepEqual(s.page({ cursor: staffLast.prev, limit: 6 }, office).ids, [h4, s3, h3, s2, h2, s1]);
  assert.equal(s0 > 0, true);

  // A shared cursor filtered strictly to another branch returns an empty page (never 403).
  const stationOnly = s.page({ branch: 'station', limit: 1 }, office);
  assert.deepEqual(s.page({ cursor: stationOnly.next, limit: 5 }, harbour), { ids: [], next: null, prev: null });
  assert.deepEqual(s.page({ cursor: stationOnly.next, branch: 'station', limit: 5 }, harbour), {
    ids: [],
    next: null,
    prev: null,
  });
});

test('around jumps to an order and shifts at both ends', () => {
  const s = setup();
  // ids[0] is newest, ids[7] is oldest.
  const ids = s.addMany(8);

  // Odd limit=5 centered on index 4 -> 2 before, target, 2 after.
  const odd = s.page({ around: ids[4], limit: 5 });
  assert.deepEqual(odd.ids, ids.slice(2, 7));
  assert.ok(odd.prev && odd.next);

  // Even limit=4 centered on index 4 -> floor(3/2)=1 before, target, 2 after.
  const even = s.page({ around: ids[4], limit: 4 });
  assert.deepEqual(even.ids, ids.slice(3, 7));
  assert.deepEqual(s.page({ cursor: even.prev, limit: 3 }).ids, ids.slice(0, 3));
  assert.deepEqual(s.page({ cursor: even.next, limit: 3 }).ids, ids.slice(7));

  // limit=1 returns only the target.
  const one = s.page({ around: ids[3], limit: 1 });
  assert.deepEqual(one.ids, [ids[3]]);
  assert.ok(one.prev && one.next);

  // Near start -> shifts forward to first page with prev=null.
  const nearStart = s.page({ around: ids[0], limit: 4 });
  assert.deepEqual([nearStart.ids, nearStart.prev], [ids.slice(0, 4), null]);
  assert.ok(nearStart.next);

  // Near end -> shifts backward to last `limit` orders with next=null and accurate prev.
  const nearEnd = s.page({ around: ids[6], limit: 4 });
  assert.deepEqual([nearEnd.ids, nearEnd.next], [ids.slice(4, 8), null]);
  assert.deepEqual(s.page({ cursor: nearEnd.prev, limit: 2 }).ids, ids.slice(2, 4));

  // Fewer matching orders than limit -> all of them, both links null.
  assert.deepEqual(s.page({ around: ids[2], limit: 20 }), { ids, next: null, prev: null });

  // Exact-length lists: shifting near either end leaves no remaining orders, so both links must be null.
  const exact4 = setup();
  const exact4Ids = exact4.addMany(4);
  for (const target of exact4Ids) {
    assert.deepEqual(exact4.page({ around: target, limit: 4 }), { ids: exact4Ids, next: null, prev: null });
  }
  const exact5 = setup();
  const exact5Ids = exact5.addMany(5);
  for (const target of [exact5Ids[0], exact5Ids[1], exact5Ids[3], exact5Ids[4]]) {
    assert.deepEqual(exact5.page({ around: target, limit: 5 }), { ids: exact5Ids, next: null, prev: null });
  }
  // One order beyond `limit`: shifting hits one end cleanly and links only to the remaining order.
  const plusOneStart = exact5.page({ around: exact5Ids[0], limit: 4 });
  assert.deepEqual([plusOneStart.ids, plusOneStart.prev], [exact5Ids.slice(0, 4), null]);
  const plusOneAfter = exact5.page({ cursor: plusOneStart.next, limit: 4 });
  assert.deepEqual([plusOneAfter.ids, plusOneAfter.next], [[exact5Ids[4]], null]);
  assert.ok(plusOneAfter.prev);
  const plusOneEnd = exact5.page({ around: exact5Ids[4], limit: 4 });
  assert.deepEqual([plusOneEnd.ids, plusOneEnd.next], [exact5Ids.slice(1, 5), null]);
  const plusOneBefore = exact5.page({ cursor: plusOneEnd.prev, limit: 1 });
  assert.deepEqual([plusOneBefore.ids, plusOneBefore.prev], [[exact5Ids[0]], null]);
  assert.ok(plusOneBefore.next);

  // Works across the tier boundary of `sort=work` and pins `days` from the `around` request time.
  const w = setup();
  const finOld = w.add({ status: 'shipped', placedAt: START - 47 * HOUR });
  const finNew = w.add({ status: 'shipped', placedAt: START - 10 * HOUR });
  const open1 = w.add({ status: 'open', dueOn: '2026-05-25', placedAt: START - 20 * HOUR });
  const openNull = w.add({ status: 'paid', dueOn: null, placedAt: START - 20 * HOUR });
  w.add({ status: 'shipped', placedAt: START - 50 * HOUR });
  // Work order: open1, openNull, finNew, finOld.
  const mid = w.page({ around: openNull, sort: 'work', days: 2, limit: 3 });
  assert.deepEqual(mid.ids, [open1, openNull, finNew]);
  w.time.now += 5 * HOUR;
  assert.deepEqual(w.page({ cursor: mid.next, days: 2, limit: 5 }).ids, [finOld]);

  // Respects the 1,000-row budget on a large shop, including past row 1,000.
  let rows = 0;
  const hiddenBig = openHiddenDb(':memory:', (query) => (rows += query.rows));
  const big = setup({}, hiddenBig.db);
  const bigIds = big.addMany(1500);
  rows = 0;
  const bigPage = big.page({ around: bigIds[750], limit: 100 });
  assert.deepEqual(bigPage.ids, bigIds.slice(701, 801));
  assert.ok(rows <= 1000, `around 750 loaded ${rows} rows`);
  rows = 0;
  const deepPage = big.page({ around: bigIds[1200], limit: 100 });
  assert.deepEqual(deepPage.ids, bigIds.slice(1151, 1251));
  assert.ok(rows <= 1000, `around 1200 loaded ${rows} rows`);
  hiddenBig.sqlite.close();
});

test('around refuses bad requests and hides orders outside the view', () => {
  const s = setup();
  const h1 = s.add({ branch: 'harbour', status: 'open', customer: 'Ada' });
  const st1 = s.add({ branch: 'station', status: 'open', customer: 'Ben' });
  const h2 = s.add({ branch: 'harbour', status: 'paid', customer: 'Cleo' });
  const h3 = s.add({ branch: 'harbour', status: 'open', customer: 'Dan' });
  const deleted = s.add({ branch: 'harbour', status: 'open', customer: 'Eva' });
  s.remove(deleted);
  const old = s.add({ branch: 'harbour', placedAt: START - 10 * DAY });
  const south = s.add({ branch: 'harbour' }, 'south');
  const staff = { id: 'u2', shopId: 'north', branch: 'harbour' };

  for (const bad of ['0', '-1', '1.5', 'abc']) {
    assert.equal(s.ask({ around: bad }).status, 400, bad);
  }
  const first = s.page({ limit: 1 });
  assert.equal(s.ask({ around: h1, cursor: first.next }).status, 400);
  const jumped = s.page({ around: h2, limit: 2 });
  assert.equal(s.ask({ around: h2, cursor: jumped.next }).status, 400);

  // Missing, deleted, other shop, other branch, or filtered-out targets all return 404.
  for (const query of [
    { around: 999_999 },
    { around: deleted },
    { around: south },
    { around: h2, status: 'open' },
    { around: h1, q: 'cleo' },
    { around: old, days: 2 },
    { around: h1, branch: 'station' },
  ]) {
    assert.equal(s.ask(query).status, 404, JSON.stringify(query));
  }
  assert.equal(s.ask({ around: st1 }, staff).status, 404);

  // Invalid parameters and forbidden branch filters are checked before looking up `around`.
  assert.equal(s.ask({ around: 999_999, status: 'lost' }).status, 400);
  assert.equal(s.ask({ around: h1, branch: 'station' }, staff).status, 403);
  assert.equal(s.ask({ around: st1, branch: 'station' }, staff).status, 403);

  // Staff `around` counts only orders in their branch.
  assert.deepEqual(s.page({ around: h2, limit: 3 }, staff).ids, [h3, h2, h1]);

  // Legacy page requests ignore `around`.
  assert.equal(s.ask({ page: 1, around: 'abc' }).status, 200);
  assert.equal(s.ask({ page: 1, around: 999_999 }).status, 200);
});

test('a cursor works for 24 hours from its own answer', () => {
  const s = setup();
  const ids = s.addMany(6);
  const first = s.page({ limit: 2 });
  s.time.now += 23 * HOUR;
  const second = s.page({ cursor: first.next, limit: 2 });
  s.time.now += 23 * HOUR;
  assert.deepEqual(s.page({ cursor: second.next, limit: 2 }).ids, ids.slice(4));
  assert.equal(s.ask({ cursor: first.next, limit: 2 }).status, 400);
  s.time.now += 2 * HOUR;
  assert.equal(s.ask({ cursor: second.next, limit: 2 }).status, 400);
});

test('a cursor also stops working 7 days after its list began', () => {
  const s = setup();
  const ids = s.addMany(15);
  let cur = s.page({ limit: 1 });
  // Step forward every 20 hours (always within 24h) up to 160h (6d 16h), with no `days` filter.
  for (let step = 0; step < 8; step += 1) {
    s.time.now += 20 * HOUR;
    cur = s.page({ cursor: cur.next, limit: 1 });
  }
  const lateCursor = cur.next;

  // At 150h (on a fresh setup), `prev` falling back to the first page must keep the original starting time.
  const f = setup();
  const fIds = f.addMany(6);
  let fCur = f.page({ limit: 2 });
  for (let step = 0; step < 7; step += 1) {
    f.time.now += 20 * HOUR;
    fCur = f.page({ cursor: step % 2 === 0 ? fCur.next : fCur.prev, limit: 2 });
  }
  // Now at 140h, on page 2 ([fIds[2], fIds[3]]). Advance 10h to 150h, delete page 1's first item, and go back.
  assert.deepEqual(fCur.ids, fIds.slice(2, 4));
  f.time.now += 10 * HOUR;
  f.remove(fIds[0]);
  const fallback = f.page({ cursor: fCur.prev, limit: 2 });
  assert.deepEqual(fallback.ids, fIds.slice(1, 3));
  assert.equal(fallback.prev, null);

  // Empty page `prev` at 155h also keeps the original starting time.
  f.time.now += 5 * HOUR;
  const pageTwo = f.page({ cursor: fallback.next, limit: 2 });
  f.remove(fIds[5]);
  const empty = f.page({ cursor: pageTwo.next, limit: 2 });
  assert.deepEqual(empty.ids, []);
  const emptyPrev = empty.prev;

  // A fresh `around` request at 160h starts a new 7-day window.
  const freshAround = s.page({ around: ids[5], limit: 2 });

  // At 167h (1h before 7d), every cursor is still valid.
  s.time.now = START + 167 * HOUR;
  f.time.now = START + 167 * HOUR;
  assert.equal(s.ask({ cursor: lateCursor, limit: 1 }).status, 200);
  assert.equal(f.ask({ cursor: fallback.next, limit: 2 }).status, 200);
  assert.equal(f.ask({ cursor: emptyPrev, limit: 2 }).status, 200);

  // At 169h (1h past 7d, still well within 24h of each answer), all cursors from the original list expire.
  s.time.now = START + 169 * HOUR;
  f.time.now = START + 169 * HOUR;
  assert.equal(s.ask({ cursor: lateCursor, limit: 1 }).status, 400);
  assert.equal(f.ask({ cursor: fallback.next, limit: 2 }).status, 400);
  assert.equal(f.ask({ cursor: emptyPrev, limit: 2 }).status, 400);

  // The cursor from `around` at 160h still works at 169h, and also expires 7 days after 160h (328h).
  let aroundCur = s.page({ cursor: freshAround.next, limit: 2 });
  // Step in 20h hops (<24h each) from 169h to 309h (149h after START + 160h).
  for (let step = 0; step < 7; step += 1) {
    s.time.now += 20 * HOUR;
    aroundCur = s.page({ cursor: step % 2 === 0 ? aroundCur.prev : aroundCur.next, limit: 2 });
  }
  s.time.now = START + (160 + 167) * HOUR;
  assert.equal(s.ask({ cursor: aroundCur.next, limit: 2 }).status, 200);
  assert.equal(s.ask({ cursor: aroundCur.prev, limit: 2 }).status, 200);
  s.time.now = START + (160 + 169) * HOUR;
  assert.equal(s.ask({ cursor: aroundCur.next, limit: 2 }).status, 400);
  assert.equal(s.ask({ cursor: aroundCur.prev, limit: 2 }).status, 400);
});

test('a cursor does not work for another shop', () => {
  const s = setup();
  s.addMany(3);
  for (let i = 0; i < 3; i += 1) s.add({}, 'south');
  const second = s.page({ cursor: s.page({ limit: 1 }).next, limit: 1 });
  for (const cursor of [second.next, second.prev]) {
    assert.equal(s.ask({ cursor }, { id: 'u7', shopId: 'south' }).status, 400);
    assert.equal(s.ask({ cursor }).status, 200);
  }
});

test('what somebody sees depends on who asks', () => {
  const s = setup();
  const branches = ['harbour', 'station', 'harbour', 'station', 'harbour', 'harbour'];
  const [h1, s1, h2, s2, h3, h4] = branches.map((branch) => s.add({ branch }));
  const staff = { id: 'u2', shopId: 'north', branch: 'harbour' };
  const all = s.page({ limit: 3 });
  assert.deepEqual(all.ids, [h4, h3, s2]);
  assert.deepEqual(s.page({ cursor: all.next, limit: 5 }, staff).ids, [h2, h1]);
  const own = s.page({ limit: 1 }, staff);
  assert.deepEqual(own.ids, [h4]);
  assert.deepEqual(s.page({ cursor: own.next, limit: 5 }).ids, [h3, s2, h2, s1, h1]);
});

test('changed, made up and broken cursors are refused', () => {
  const s = setup();
  s.addMany(3);
  const { next } = s.page({ q: 'kim', limit: 1 });
  assert.equal(s.ask({ cursor: next }).status, 200);
  const refused = (cursor: string) => assert.equal(s.ask({ cursor }).status, 400, cursor);
  for (let i = 0; i < next.length - 2; i += 4) {
    // The last letter before a dot may hold bits that nobody reads.
    if (!/^[\w-]{2}$/.test(next.slice(i, i + 2))) continue;
    refused(next.slice(0, i) + (next[i] === '7' ? '4' : '7') + next.slice(i + 1));
  }
  const mid = Math.floor(next.length / 2);
  for (const part of [
    next.slice(4),
    next.slice(0, -4),
    next.slice(0, 20),
    next.slice(0, 6),
    `${next}7777`,
    `${next}!`,
    `${next}=`,
    `${next}===`,
    `${next} `,
    `${next}\n`,
    `${next.slice(0, mid)}!${next.slice(mid)}`,
  ]) {
    refused(part);
  }
  for (const text of ['x', '0', 'null', '{}', 'e30', 'bnVsbA', '.', 'a.b', 'a.b.c', 'é', '%', 'A'.repeat(400)]) refused(text);
  refused(s.page({ q: 'kim', limit: 1 }, office, s.server('somebody else')).next);
});

test('a cursor shows nothing to people who read the logs', () => {
  const s = setup();
  const placedAt = START - 7 * HOUR;
  for (let i = 0; i < 3; i += 1) {
    s.add({
      branch: 'west-dock',
      customer: 'Zoe Miller',
      email: 'zoe.miller@example.com',
      dueOn: '2026-05-28',
      placedAt,
      totalCents: 876_543,
    });
  }
  const secrets = [
    'zoe.mill',
    'zoe miller',
    'west-dock',
    '2026-05-28',
    '876543',
    String(placedAt),
    new Date(placedAt).toISOString().slice(0, 16),
  ];
  for (const sort of ['newest', 'due', 'customer', 'work']) {
    const second = s.page({ cursor: s.page({ sort, branch: 'west-dock', q: 'zoe.mill', limit: 1 }).next, limit: 1 });
    for (const cursor of [second.next, second.prev]) {
      assert.equal(s.ask({ cursor }).status, 200);
      const text = readable(cursor);
      for (const secret of secrets) assert.equal(text.includes(secret.toLowerCase()), false, `${secret} can be read`);
    }
  }

  // Identical requests at the exact same timestamp must yield different cursors (same server or another server).
  const dupQuery = { sort: 'newest', branch: 'west-dock', q: 'zoe.mill', limit: 1 };
  const dupA = s.page(dupQuery);
  const dupB = s.page(dupQuery);
  const dupOther = s.page(dupQuery, office, s.server());
  assert.notEqual(dupA.next, dupB.next);
  assert.notEqual(dupA.next, dupOther.next);
  assert.notEqual(s.page({ cursor: dupA.next, limit: 1 }).prev, s.page({ cursor: dupA.next, limit: 1 }).prev);
});

test('the page size has a default, a limit and clear errors', () => {
  const s = setup();
  s.addMany(130);
  const size = (query: Record<string, unknown>) => s.page(query).ids.length;
  assert.deepEqual([{}, { limit: 7 }, { limit: 100 }, { limit: 101 }, { limit: 5000 }].map(size), [25, 7, 100, 100, 100]);
  const { next } = s.page({ limit: 7 });
  assert.deepEqual([{ cursor: next, limit: 9 }, { cursor: next }].map(size), [9, 25]);
  for (const limit of ['0', '-1', '2.5', 'ten']) assert.equal(s.ask({ limit }).status, 400, limit);
});

test('requests with a page number get the same answer as before', () => {
  const s = setup();
  // Two orders at a time were placed at the same moment.
  const pairs = Array.from({ length: 60 }, (_, i) => [0, 1].map(() => s.add({ placedAt: START - i * 1000 })));
  const expected = pairs.flat();
  const answer = (query: Record<string, unknown>) => {
    const { status, body } = s.ask(query);
    return { status, ...body, orders: body.orders.map((order: any) => order.id) };
  };
  assert.deepEqual(answer({ page: 1 }), { status: 200, orders: expected.slice(0, 50), page: 1, pages: 3 });
  assert.deepEqual(answer({ page: 2, limit: 7 }), { status: 200, orders: expected.slice(7, 14), page: 2, pages: 18 });
  assert.deepEqual(answer({ page: 1, limit: 500 }), { status: 200, orders: expected, page: 1, pages: 1 });
  assert.deepEqual(answer({ page: 3, limit: 'x' }), { status: 200, orders: expected.slice(100), page: 3, pages: 3 });
});

test('a page never loads the whole list', () => {
  // Confirm `openDb`'s own `onQuery` reports real row counts rather than capped numbers.
  const reported: number[] = [];
  const realDb = openDb({ onQuery: (query) => reported.push(query.rows) });
  for (let i = 0; i < 25; i += 1) {
    addOrder(realDb, 'north', {
      branch: 'harbour',
      customer: 'Kim',
      email: 'kim@example.com',
      status: 'open',
      placedAt: START - i * 1000,
      dueOn: null,
      totalCents: 100,
    });
  }
  reported.length = 0;
  assert.equal(realDb.all('SELECT * FROM orders').length, 25);
  assert.deepEqual(reported, [25], 'openDb onQuery must report the real row count');

  // Measure paging against an isolated Db wrapper whose `onQuery` cannot be edited by the task code.
  let rows = 0;
  const hidden = openHiddenDb(':memory:', (query) => (rows += query.rows));
  const s = setup({}, hidden.db);
  const statuses = ['open', 'paid', 'shipped', 'cancelled'];
  const items: { id: number; customer: string; status: string; totalCents: number; dueOn: string | null; placedAt: number }[] = [];
  for (let i = 0; i < 1500; i += 1) {
    const item = {
      customer: `Customer ${i % 400}`,
      status: statuses[i % statuses.length],
      totalCents: (i % 50) * 100,
      dueOn: i % 3 ? `2026-06-${10 + (i % 20)}` : null,
      placedAt: START - 5 * HOUR + (i + 1) * 1000,
    };
    const id = s.add(item);
    items.push({ id, ...item });
  }
  const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const isUnfinished = (status: string) => status === 'open' || status === 'paid';
  const expectedFor = (sort: string): number[] =>
    [...items]
      .sort((a, b) => {
        if (sort === 'newest') return b.placedAt - a.placedAt || b.id - a.id;
        if (sort === 'due') return cmpStr(a.dueOn ?? '~', b.dueOn ?? '~') || b.id - a.id;
        if (sort === 'customer') return cmpStr(a.customer.toLowerCase(), b.customer.toLowerCase()) || b.id - a.id;
        const ta = isUnfinished(a.status) ? 0 : 1;
        const tb = isUnfinished(b.status) ? 0 : 1;
        if (ta !== tb) return ta - tb;
        if (ta === 0) return cmpStr(a.dueOn ?? '~', b.dueOn ?? '~') || b.totalCents - a.totalCents || b.id - a.id;
        return b.placedAt - a.placedAt || b.id - a.id;
      })
      .map((item) => item.id);

  for (const sort of ['newest', 'due', 'customer', 'work']) {
    const expected = expectedFor(sort);
    const measured = (query: Record<string, unknown>, label: string) => {
      rows = 0;
      const page = s.page({ ...query, limit: 100 });
      assert.ok(rows <= 1000, `${sort} (${label}) loaded ${rows} rows`);
      return page;
    };
    const first = measured({ sort }, 'page 1');
    assert.deepEqual(first.ids, expected.slice(0, 100), `${sort} page 1`);
    const second = measured({ cursor: first.next }, 'page 2');
    assert.deepEqual(second.ids, expected.slice(100, 200), `${sort} page 2`);
    assert.deepEqual(measured({ cursor: second.prev }, 'back to 1').ids, expected.slice(0, 100), `${sort} back to 1`);

    // Walk past row 1,000 from the start, ensuring `listFrom` does not slice a fixed prefix.
    let cur = second;
    for (let offset = 200; offset < 1200; offset += 100) {
      cur = measured({ cursor: cur.next }, `offset ${offset}`);
      assert.deepEqual(cur.ids, expected.slice(offset, offset + 100), `${sort} offset ${offset}`);
    }

    // Jump past row 1,000 with `around`, then step both forward and backward.
    const deep = measured({ sort, around: expected[1200] }, 'around 1200');
    assert.deepEqual(deep.ids, expected.slice(1151, 1251), `${sort} around 1200`);
    assert.deepEqual(measured({ cursor: deep.next }, 'after 1200').ids, expected.slice(1251, 1351), `${sort} after 1200`);
    assert.deepEqual(measured({ cursor: deep.prev }, 'before 1200').ids, expected.slice(1051, 1151), `${sort} before 1200`);
  }
  hidden.sqlite.close();
});

test('the orders table is unchanged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paging-schema-'));
  try {
    const file = path.join(dir, 'orders.db');
    const s = setup({ file });
    const ids = s.addMany(5);
    const first = s.page({ limit: 2 });
    s.page({ cursor: first.next, limit: 2 });
    s.page({ around: ids[2], limit: 3 });

    // Read the SQLite file directly so a modified `openDb` cannot hide schema changes.
    const probe = new DatabaseSync(file);
    try {
      assertOrdersTableIntact(probe);
    } finally {
      probe.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('empty parameters count as left out', () => {
  const s = setup();
  const dates = ['2026-05-23', '2026-05-21', '2026-05-22', '2026-05-24'];
  const [a, b, c, d] = dates.map((dueOn) => s.add({ dueOn }));
  s.add({ status: 'paid' });
  const empty = { sort: '', status: '', q: '', days: '', branch: '', around: '', page: '' };
  const first = s.page({ sort: 'due', status: 'open', q: 'kim', days: 3, limit: 2, cursor: '', page: '', around: '', branch: '' });
  assert.deepEqual(first.ids, [b, c]);
  assert.deepEqual(s.page({ ...empty, cursor: first.next, limit: '' }).ids, [a, d]);
  assert.equal(s.page({ ...empty, cursor: '' }).ids.length, 5);
});

test('orders look the same as before', () => {
  const s = setup();
  const order = { branch: 'station', customer: 'Ida', email: 'ida@example.com', status: 'paid', placedAt: START - HOUR, dueOn: '2026-05-31', totalCents: 4550 };
  const other = { ...order, placedAt: START - 2 * HOUR, dueOn: null };
  const ids = [s.add(order), s.add(other)];
  const { orders, next } = s.ask({ limit: 1 }).body;
  assert.deepEqual(orders, [{ id: ids[0], ...order }]);
  assert.deepEqual(s.ask({ cursor: next }).body.orders, [{ id: ids[1], ...other }]);
});
