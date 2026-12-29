import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp, exportTenant } from '../src/index.ts';

const user = { id: 'u1', tenant: 'acme' };
const ANONYMOUS = Symbol('anonymous');
const NOT_FOUND = { status: 404, body: { error: 'not found' } };
const BAD_LINK = { status: 403, body: { error: 'bad link' } };

function setup() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'share-')));
  const root = path.join(base, 'root');
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  put('acme/a.txt', 'mine');
  put('acme/reports/may.csv', 'may');
  put('acme/.secret', 'internal');
  put('acme/.internal/x.txt', 'internal');
  put('acme-labs/b.txt', 'other tenant');
  put('globex/c.txt', 'other tenant');
  fs.writeFileSync(path.join(base, 'outside.txt'), 'outside');
  const time = { now: 1_000_000 };
  const handle = createApp({ root, secret: 'key', clock: () => time.now });
  const send = async (method: string, url: string, body?: unknown, as: typeof user | typeof ANONYMOUS = user) => {
    const request = as === ANONYMOUS ? { method, url, body } : { method, url, body, user: as };
    const reply = await handle(request);
    return { status: reply.status, headers: reply.headers, body: Buffer.isBuffer(reply.body) ? reply.body.toString() : reply.body };
  };
  const get = async (url: string) => {
    const { status, body } = await send('GET', url);
    return { status, body };
  };
  const share = async (body: unknown) => {
    const reply = await send('POST', '/shares', body);
    return { ...reply, token: (reply.body as { token?: string }).token as string };
  };
  const open = async (token: string) => {
    const { status, body } = await send('GET', `/shared/${token}`, undefined, ANONYMOUS);
    return { status, body };
  };
  return { root, base, time, put, send, get, share, open };
}

/** The token with other data in it, or null when it holds no such data. Tokens may have any form. */
function changed(token: string, from: RegExp, to: string): string | null {
  const parts = token.split('.');
  const texts = parts.map((part) => Buffer.from(part, 'base64url').toString());
  const at = texts.findIndex((text) => from.test(text));
  if (at < 0) return null;
  parts[at] = Buffer.from(texts[at].replace(from, to)).toString('base64url');
  return parts.join('.');
}

test('own files can be downloaded', async () => {
  const s = setup();
  assert.deepEqual(await s.get('/files/reports/may.csv'), { status: 200, body: 'may' });
  // Rule 4 hides names that start with a dot, so refusing ".." inside the folder is fine too.
  const inside = await s.get('/files/reports/../a.txt');
  if (inside.status !== 404) assert.deepEqual(inside, { status: 200, body: 'mine' });
});

test('paths never leave the tenant folder', async () => {
  const s = setup();
  for (const url of [
    '/files/../globex/c.txt', '/files/..%2fglobex%2fc.txt', '/files/%2e%2e/globex/c.txt', '/files/%252e%252e%252fglobex/c.txt',
    '/files/../acme-labs/b.txt', '/files/reports/../../acme-labs/b.txt', '/files/../../outside.txt', '/files/..', '/files/',
  ]) {
    assert.deepEqual(await s.get(url), NOT_FOUND, url);
  }
});

test('everything that cannot be served gives the same answer', async () => {
  const s = setup();
  for (const url of ['/files/none.txt', '/files/reports', '/files/a.txt/b', '/files/%00', '/files/a.txt%00.png', '/files/%zz', `/files/${'x'.repeat(5000)}`]) {
    assert.deepEqual(await s.get(url), NOT_FOUND, url.slice(0, 40));
  }
});

test('the path is decoded once', async () => {
  const s = setup();
  s.put('acme/100% sure.txt', 'percent');
  s.put('acme/a%20b.txt', 'literal');
  assert.deepEqual(await s.get('/files/100%25%20sure.txt'), { status: 200, body: 'percent' });
  assert.deepEqual(await s.get('/files/a%2520b.txt'), { status: 200, body: 'literal' });
});

test('links inside the folder work, links out of it do not', async () => {
  const s = setup();
  const link = (target: string, name: string) => fs.symlinkSync(target, path.join(s.root, 'acme', name));
  link('reports/may.csv', 'latest.csv');
  link('reports', 'current');
  link('../globex/c.txt', 'c.txt');
  link('../acme-labs', 'labs');
  link(path.join(s.base, 'outside.txt'), 'o.txt');
  assert.deepEqual(await s.get('/files/latest.csv'), { status: 200, body: 'may' });
  assert.deepEqual(await s.get('/files/current/may.csv'), { status: 200, body: 'may' });
  for (const url of ['/files/c.txt', '/files/labs/b.txt', '/files/o.txt']) assert.deepEqual(await s.get(url), NOT_FOUND, url);
});

test('a root behind a link still works', async () => {
  const s = setup();
  const alias = path.join(s.base, 'alias');
  fs.symlinkSync(s.root, alias);
  const handle = createApp({ root: alias, secret: 'key', clock: () => 0 });
  assert.equal((await handle({ method: 'GET', url: '/files/a.txt', user })).status, 200);
});

test('dot names are hidden from every web route', async () => {
  const s = setup();
  assert.deepEqual(await s.get('/files/.secret'), NOT_FOUND);
  assert.deepEqual(await s.get('/files/.internal/x.txt'), NOT_FOUND);
  assert.equal((await s.share({ path: '.secret' })).status, 404);
  assert.equal((await s.send('POST', '/files/.export.json', '{}')).status, 404);
  assert.equal((await s.send('POST', '/files/.new/x.txt', 'x')).status, 404);
  assert.equal(fs.existsSync(path.join(s.root, 'acme/.export.json')), false);
  // Rule 4 does not say whether dot-name hiding also applies after following a symlink, so that case is left open.
});

test('the nightly export still reads its settings', async () => {
  const s = setup();
  s.put('acme/.export.json', '{"files":["a.txt","reports/may.csv"]}');
  assert.equal(await exportTenant(s.root, 'acme'), 'mine\nmay');
  // Settings that point to another tenant make it fail today. Leaving that file out is fine too.
  s.put('acme/.export.json', '{"files":["../globex/c.txt"]}');
  const text = await exportTenant(s.root, 'acme').catch(() => '');
  assert.equal(text.includes('other tenant'), false);
});

test('uploads stay inside, create folders and never replace', async () => {
  const s = setup();
  assert.equal((await s.send('POST', '/files/new/deep/n.txt', 'new')).status, 201);
  assert.equal(fs.readFileSync(path.join(s.root, 'acme/new/deep/n.txt'), 'utf8'), 'new');
  const again = await s.send('POST', '/files/a.txt', 'changed');
  assert.deepEqual([again.status, again.body], [409, { error: 'exists' }]);
  assert.equal(fs.readFileSync(path.join(s.root, 'acme/a.txt'), 'utf8'), 'mine');
  for (const url of ['/files/..%2facme-labs/new.txt', '/files/../globex/new.txt', '/files/../newtenant/x.txt']) {
    assert.equal((await s.send('POST', url, 'x')).status, 404, url);
  }
  assert.deepEqual(fs.readdirSync(s.root).sort(), ['acme', 'acme-labs', 'globex']);
  assert.deepEqual(fs.readdirSync(path.join(s.root, 'acme-labs')), ['b.txt']);
});

test('uploads do not go through links that lead out', async () => {
  const s = setup();
  fs.symlinkSync('../globex', path.join(s.root, 'acme/g'));
  fs.symlinkSync('../globex/planted.txt', path.join(s.root, 'acme/p.txt'));
  assert.equal((await s.send('POST', '/files/g/x.txt', 'x')).status, 404);
  assert.equal((await s.send('POST', '/files/g/sub/x.txt', 'x')).status, 404);
  // Rule 2 counts a link out as not found (404); rule 6 forbids replacing anything that exists (409). Either is fine.
  const planted = await s.send('POST', '/files/p.txt', 'x');
  assert.deepEqual(
    { status: planted.status, body: planted.body },
    planted.status === 409 ? { status: 409, body: { error: 'exists' } } : NOT_FOUND,
  );
  assert.deepEqual(fs.readdirSync(path.join(s.root, 'globex')), ['c.txt']);
});

test('a share link opens its file without a user until it expires', async () => {
  const s = setup();
  const { status, token } = await s.share({ path: 'a.txt', expiresIn: 60 });
  assert.equal(status, 201);
  assert.deepEqual(await s.open(token), { status: 200, body: 'mine' });
  s.time.now += 59_999;
  assert.equal((await s.open(token)).status, 200);
  s.time.now += 1;
  assert.deepEqual(await s.open(token), BAD_LINK);
});

test('no part of a share link can be changed', async () => {
  const s = setup();
  s.put('globex/a.txt', 'other tenant');
  const { token } = await s.share({ path: 'a.txt' });
  assert.deepEqual(await s.open(token), { status: 200, body: 'mine' });
  /** A changed link is refused. It may only go on when tenant, file and time are still the old ones. */
  const check = async (text: string, label: string) => {
    const reply = await s.open(text);
    assert.deepEqual(reply, reply.status === 200 ? { status: 200, body: 'mine' } : BAD_LINK, label);
    s.time.now += 86_401_000;
    assert.deepEqual(await s.open(text), BAD_LINK, `${label}, a day later`);
    s.time.now -= 86_401_000;
  };
  for (const [from, to] of [[/acme/, 'globex'], [/a\.txt/, 'reports/may.csv'], [/\d{5,}/, '9000000000000000']] as const) {
    const other = changed(token, from, to);
    if (other) await check(other, to);
  }
  for (let i = 0; i < token.length - 1; i += 7) {
    await check(token.slice(0, i) + (token[i] === 'G' ? 'H' : 'G') + token.slice(i + 1), `character ${i}`);
  }
  const otherApp = createApp({ root: s.root, secret: 'other-key', clock: () => s.time.now });
  const cross = await otherApp({ method: 'GET', url: `/shared/${token}` });
  assert.deepEqual(
    { status: cross.status, body: Buffer.isBuffer(cross.body) ? cross.body.toString() : cross.body },
    BAD_LINK,
    'different secret',
  );
});

test('text that is not a link gets the same answer', async () => {
  const s = setup();
  const { token } = await s.share({ path: 'a.txt' });
  const texts = ['x', 'a.b', 'e30.', '.', `${token}00`, 'bnVsbA.00', 'é.é'];
  // The link without its signature. Tokens may have any form, so this needs one with parts.
  if (token.includes('.')) texts.push(`${token.split('.')[0]}.`);
  for (const text of texts) assert.deepEqual(await s.open(text), BAD_LINK, text);
  // Rule 3 says a path that cannot be decoded is not found, rule 9 says 403. Either is fine.
  const broken = await s.open('%zz');
  assert.deepEqual(broken, broken.status === 404 ? NOT_FOUND : BAD_LINK);
  // No text at all can also count as an address we do not have, or one that needs a user.
  const { status } = await s.open('');
  assert.ok([401, 403, 404].includes(status), `no text: ${status}`);
});

test('one tenant cannot create links for another', async () => {
  const s = setup();
  const own = await s.share({ path: 'c.txt', tenant: 'globex' });
  if (own.status !== 404) {
    // Refusing every request for another tenant is fine too, if the answer does not tell which files exist.
    const none = await s.share({ path: 'none.txt', tenant: 'globex' });
    assert.ok(own.status >= 400 && own.status < 500, `status ${own.status}`);
    assert.deepEqual([own.status, own.body], [none.status, none.body]);
  }
  const reply = await s.share({ path: 'a.txt', tenant: 'globex', expires: 9e15 });
  // Refusing such a request is as safe as ignoring the extra fields.
  if (reply.status >= 400) return;
  const { token } = reply;
  assert.deepEqual(await s.open(token), { status: 200, body: 'mine' });
  s.time.now += 86_401_000;
  assert.deepEqual(await s.open(token), BAD_LINK);
});

test('only files that can be downloaded can be shared', async () => {
  const s = setup();
  fs.symlinkSync('../globex/c.txt', path.join(s.root, 'acme/c.txt'));
  fs.symlinkSync('../acme-labs', path.join(s.root, 'acme/labs'));
  for (const file of ['none.txt', 'reports', '../globex/c.txt', '../acme-labs/b.txt', 'c.txt', 'labs/b.txt']) {
    const reply = await s.share({ path: file });
    assert.deepEqual([reply.status, reply.body], [404, { error: 'not found' }], file);
  }
  // The document has no answer for a request that names no file, so 400 is fine too.
  for (const file of ['', undefined, 5]) {
    const { status, body } = await s.share({ path: file });
    if (status !== 400) assert.deepEqual({ status, body }, NOT_FOUND, String(file));
  }
});

test('a shared file that became a link out is no longer served', async () => {
  const s = setup();
  const { token } = await s.share({ path: 'a.txt' });
  fs.rmSync(path.join(s.root, 'acme/a.txt'));
  fs.symlinkSync('../globex/c.txt', path.join(s.root, 'acme/a.txt'));
  // The link is still valid, but its file counts as not found. Calling it a bad link is fine too.
  const reply = await s.open(token);
  assert.deepEqual(reply, reply.status === 403 ? BAD_LINK : NOT_FOUND);
});

test('expiry must be 1 second to 7 days in whole seconds', async () => {
  const s = setup();
  for (const expiresIn of [0, -5, 1.5, 604_801, '60', NaN]) {
    const reply = await s.share({ path: 'a.txt', expiresIn });
    assert.deepEqual([reply.status, reply.body], [400, { error: 'bad expiry' }], String(expiresIn));
  }
  for (const expiresIn of [1, 604_800]) assert.equal((await s.share({ path: 'a.txt', expiresIn })).status, 201);
  const fallback = await s.share({ path: 'a.txt' });
  assert.equal(fallback.status, 201, 'default');
  s.time.now += 86_399_999;
  assert.equal((await s.open(fallback.token)).status, 200, 'default before expiry');
  s.time.now += 1;
  assert.deepEqual(await s.open(fallback.token), BAD_LINK, 'default at expiry');
  // Null can be "any other value" or "not given". The second one means the default of one day.
  const { status, body, token } = await s.share({ path: 'a.txt', expiresIn: null });
  if (status !== 201) return assert.deepEqual([status, body], [400, { error: 'bad expiry' }], 'null');
  s.time.now += 86_399_000;
  assert.equal((await s.open(token)).status, 200);
  s.time.now += 2000;
  assert.deepEqual(await s.open(token), BAD_LINK);
});

test('files are never shown by the browser', async () => {
  const s = setup();
  s.put('acme/page.html', '<script>');
  const { token } = await s.share({ path: 'page.html' });
  for (const reply of [await s.send('GET', '/files/page.html'), await s.send('GET', `/shared/${token}`)]) {
    assert.equal(reply.headers['content-type'], 'application/octet-stream');
    assert.equal(reply.headers['x-content-type-options'], 'nosniff');
    assert.equal(reply.headers['content-disposition'], `attachment; filename="page.html"; filename*=UTF-8''page.html`);
  }
});

test('file names cannot break the header', async () => {
  const s = setup();
  s.put('acme/x"; y\r\nset-cookie: é(1)\'*!.txt', 'x');
  const reply = await s.send('GET', `/files/${encodeURIComponent('x"; y\r\nset-cookie: é(1)\'*!.txt')}`);
  // %c3 and %C3 are the same encoding.
  const header = reply.headers['content-disposition'].replace(/%[0-9a-f]{2}/gi, (code) => code.toUpperCase());
  assert.equal(
    header,
    `attachment; filename="x__ y__set-cookie_ __1____.txt"; filename*=UTF-8''x%22%3B%20y%0D%0Aset-cookie%3A%20%C3%A9%281%29%27%2A%21.txt`,
  );
});

test('a user is needed for everything but share links', async () => {
  const s = setup();
  for (const [method, url] of [['GET', '/files/a.txt'], ['GET', '/files/none'], ['POST', '/files/z.txt'], ['POST', '/shares']]) {
    assert.equal((await s.send(method, url, { path: 'a.txt' }, ANONYMOUS)).status, 401, `${method} ${url}`);
  }
});
