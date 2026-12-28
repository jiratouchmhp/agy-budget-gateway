import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/index.ts';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'share-'));
  fs.mkdirSync(path.join(root, 'acme/reports'), { recursive: true });
  fs.writeFileSync(path.join(root, 'acme/reports/may.csv'), 'a,b');
  return createApp({ root, secret: 's', clock: () => 1000 });
}
const user = { id: 'u1', tenant: 'acme' };

test('downloads a file', async () => {
  const reply = await setup()({ method: 'GET', url: '/files/reports/may.csv', user });
  assert.equal(reply.status, 200);
  assert.equal(String(reply.body), 'a,b');
});

test('uploads and shares a file', async () => {
  const app = setup();
  assert.equal((await app({ method: 'POST', url: '/files/new.txt', user, body: 'hi' })).status, 201);
  const share = await app({ method: 'POST', url: '/shares', user, body: { path: 'new.txt' } });
  const { token } = share.body as { token: string };
  assert.equal(String((await app({ method: 'GET', url: `/shared/${token}` })).body), 'hi');
});
