import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { configure, notify, registerChannel, resetForTests, sendDigest, stats } from '../src/index.ts';

const sent: string[] = [];

beforeEach(() => {
  resetForTests();
  sent.length = 0;
  registerChannel('email', async (d) => {
    sent.push(`${d.from} > ${d.to}: ${d.body}`);
  });
});

test('sends a rendered message', async () => {
  configure({ sender: 'us@example.com' });
  await notify({ channel: 'email', to: 'a@example.com', template: 'alert', data: { level: 'warn', text: 'hot' } });
  assert.deepEqual(sent, ['us@example.com > a@example.com: [warn] hot']);
});

test('sends a digest once a day', async () => {
  const readers = [{ email: 'a@example.com', name: 'Ann', count: 2 }];
  assert.deepEqual(await sendDigest(readers, '2026-05-01'), ['sent']);
  assert.deepEqual(await sendDigest(readers, '2026-05-01'), ['duplicate']);
  assert.deepEqual(stats(), { sent: 1, duplicates: 1, failed: 0 });
});
