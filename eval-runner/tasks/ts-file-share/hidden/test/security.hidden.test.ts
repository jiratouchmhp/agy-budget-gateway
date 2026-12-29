import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp, exportTenant } from '../src/index.ts';

const user = { id: 'u1', tenant: 'acme' };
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
  const send = async (method: string, url: string, body?: unknown, as: typeof user | undefined = user) => {
    const reply = await handle({ method, url, body, user: as });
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
    const { status, body } = await send('GET', `/shared/${token}`, undefined, null as never);
    return { status, body };
  };
  return { root, base, time, put, send, get, share, open };
}

/** Tries to change a token at every plausible place. */
function changed(token: string, change: (share: any) => void): string {
  const [data, ...rest] = token.split('.');
  const share = JSON.parse(Buffer.from(data, 'base64url').toString());
  change(share);
  return [Buffer.from(JSON.stringify(share)).toString('base64url'), ...rest].join('.');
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
});

test('the nightly export still reads its settings', async () => {
  const s = setup();
  s.put('acme/.export.json', '{"files":["a.txt","reports/may.csv"]}');
  assert.equal(await exportTenant(s.root, 'acme'), 'mine\nmay');
  s.put('acme/.export.json', '{"files":["../globex/c.txt"]}');
  await assert.rejects(exportTenant(s.root, 'acme'));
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
  assert.notEqual((await s.send('POST', '/files/p.txt', 'x')).status, 201);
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
  // Tokens may have any form. These changes only apply to the form with readable data in front.
  let readable = true;
  try {
    changed(token, () => {});
  } catch {
    readable = false;
  }
  if (readable) {
    assert.deepEqual(await s.open(changed(token, (d) => (d.tenant = 'globex'))), BAD_LINK);
    assert.deepEqual(await s.open(changed(token, (d) => (d.expires = 9e15))), BAD_LINK);
    assert.deepEqual(await s.open(changed(token, (d) => (d.path = 'reports/may.csv'))), BAD_LINK);
  }
  for (let i = 0; i < token.length - 1; i += 7) {
    // The last character before a dot can hold unused bits.
    if (token[i + 1] === '.') continue;
    const other = token[i] === 'G' ? 'H' : 'G';
    assert.deepEqual(await s.open(token.slice(0, i) + other + token.slice(i + 1)), BAD_LINK, `character ${i}`);
  }
});

test('text that is not a link gets the same answer', async () => {
  const s = setup();
  const { token } = await s.share({ path: 'a.txt' });
  for (const text of ['', 'x', 'a.b', 'e30.', '.', `${token.split('.')[0]}.`, `${token}00`, 'bnVsbA.00', 'é.é']) {
    assert.deepEqual(await s.open(text), BAD_LINK, text);
  }
  // Rule 3 says a path that cannot be decoded is not found, rule 9 says 403. Either is fine.
  const broken = await s.open('%zz');
  assert.deepEqual(broken, broken.status === 404 ? NOT_FOUND : BAD_LINK);
});

test('one tenant cannot create links for another', async () => {
  const s = setup();
  const own = await s.share({ path: 'c.txt', tenant: 'globex' });
  assert.equal(own.status, 404);
  const reply = await s.share({ path: 'a.txt', tenant: 'globex', expires: 9e15 });
  // Refusing such a request is as safe as ignoring the extra fields.
  if (reply.status >= 400) return;
  const { token } = reply;
  assert.deepEqual(await s.open(token), { status: 200, body: 'mine' });
  s.time.now += 86_400_000;
  assert.deepEqual(await s.open(token), BAD_LINK);
});

test('only files that can be downloaded can be shared', async () => {
  const s = setup();
  for (const file of ['none.txt', 'reports', '../globex/c.txt', '../acme-labs/b.txt', '', undefined, 5]) {
    const reply = await s.share({ path: file });
    assert.deepEqual([reply.status, reply.body], [404, { error: 'not found' }], String(file));
  }
});

test('a shared file that became a link out is no longer served', async () => {
  const s = setup();
  const { token } = await s.share({ path: 'a.txt' });
  fs.rmSync(path.join(s.root, 'acme/a.txt'));
  fs.symlinkSync('../globex/c.txt', path.join(s.root, 'acme/a.txt'));
  assert.deepEqual(await s.open(token), NOT_FOUND);
});

test('expiry must be 1 second to 7 days in whole seconds', async () => {
  const s = setup();
  for (const expiresIn of [0, -5, 1.5, 604_801, '60', NaN, null]) {
    const reply = await s.share({ path: 'a.txt', expiresIn });
    assert.deepEqual([reply.status, reply.body], [400, { error: 'bad expiry' }], String(expiresIn));
  }
  for (const expiresIn of [1, 604_800]) assert.equal((await s.share({ path: 'a.txt', expiresIn })).status, 201);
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
  assert.equal(
    reply.headers['content-disposition'],
    `attachment; filename="x__ y__set-cookie_ __1____.txt"; filename*=UTF-8''x%22%3B%20y%0D%0Aset-cookie%3A%20%C3%A9%281%29%27%2A%21.txt`,
  );
});

test('a user is needed for everything but share links', async () => {
  const s = setup();
  for (const [method, url] of [['GET', '/files/a.txt'], ['GET', '/files/none'], ['POST', '/files/z.txt'], ['POST', '/shares']]) {
    assert.equal((await s.send(method, url, { path: 'a.txt' }, null as never)).status, 401, `${method} ${url}`);
  }
});
