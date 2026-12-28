import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test, { beforeEach } from 'node:test';
import * as pkg from '../src/index.ts';
import type { Delivery } from '../src/index.ts';

const { createNotifier, configure, notify, registerChannel, registerTemplate, resetForTests, stats } = pkg as any;

function box() {
  const got: Delivery[] = [];
  return { got, channel: async (d: Delivery) => void got.push(d) };
}

const alert = (extra = {}) => ({ channel: 'email', to: 'a@example.com', template: 'alert', data: { level: 'warn', text: 'x' }, ...extra });

beforeEach(() => resetForTests());

/** Runs a script against the package in a new process. */
function fresh(script: string, env: Record<string, string> = {}): string {
  const full = { ...process.env, ...env };
  delete full.NODE_TEST_CONTEXT;
  return execFileSync('node', ['--input-type=module', '-e', script], { cwd: process.cwd(), env: full, encoding: 'utf8' }).trim();
}

test('two notifiers have their own settings and channels', async () => {
  const a = box();
  const b = box();
  const one = createNotifier({ sender: 'one@example.com', channels: { email: a.channel } });
  const two = createNotifier({ sender: 'two@example.com', channels: { email: b.channel } });
  one.configure({ sender: 'uno@example.com' });
  await one.notify(alert());
  await two.notify(alert());
  assert.deepEqual(a.got.map((d) => d.from), ['uno@example.com']);
  assert.deepEqual(b.got.map((d) => d.from), ['two@example.com']);
  one.registerChannel('sms', a.channel);
  await assert.rejects(two.notify(alert({ channel: 'sms' })), /Unknown channel/);
});

test('templates and compiled templates are not shared', async () => {
  const a = box();
  const b = box();
  const one = createNotifier({ channels: { email: a.channel } });
  const two = createNotifier({ channels: { email: b.channel } });
  await one.notify(alert());
  await two.notify(alert());
  one.registerTemplate('alert', 'ONE {text}');
  await one.notify(alert());
  await two.notify(alert());
  assert.deepEqual(a.got.map((d) => d.body), ['[warn] x', 'ONE x']);
  assert.deepEqual(b.got.map((d) => d.body), ['[warn] x', '[warn] x']);
});

test('sent messages and counters are not shared', async () => {
  const a = box();
  const one = createNotifier({ channels: { email: a.channel } });
  const two = createNotifier({ channels: { email: a.channel } });
  assert.equal(await one.notify(alert({ dedupeKey: 'k' })), 'sent');
  assert.equal(await two.notify(alert({ dedupeKey: 'k' })), 'sent');
  assert.equal(await one.notify(alert({ dedupeKey: 'k' })), 'duplicate');
  assert.deepEqual(one.stats(), { sent: 1, duplicates: 1, failed: 0 });
  assert.deepEqual(two.stats(), { sent: 1, duplicates: 0, failed: 0 });
});

test('deliveries in progress are not shared', async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let calls = 0;
  const channels = { email: () => ((calls += 1), gate) };
  const one = createNotifier({ channels });
  const two = createNotifier({ channels });
  const all = Promise.all([one, one, two].map((n) => n.notify(alert({ dedupeKey: 'k' }))));
  release();
  assert.deepEqual(await all, ['sent', 'duplicate', 'sent']);
  assert.equal(calls, 2);
});

test('the options object is copied', async () => {
  const a = box();
  const b = box();
  const options: any = { sender: 'one@example.com', channels: { email: a.channel } };
  const one = createNotifier(options);
  options.sender = 'changed@example.com';
  options.channels.email = b.channel;
  options.channels.sms = b.channel;
  await one.notify(alert());
  assert.deepEqual(a.got.map((d) => d.from), ['one@example.com']);
  await assert.rejects(one.notify(alert({ channel: 'sms' })), /Unknown channel/);
});

test('functions work after being taken out of the object', async () => {
  const a = box();
  const { notify: send, configure: set, registerChannel: add, registerTemplate: template, stats: count } = createNotifier();
  add('email', a.channel);
  set({ sender: 'solo@example.com' });
  template('alert', 'T {text}');
  assert.deepEqual(await Promise.all([alert(), alert()].map((m) => send(m))), ['sent', 'sent']);
  assert.deepEqual(a.got[0], { from: 'solo@example.com', to: 'a@example.com', body: 'T x' });
  assert.equal(count().sent, 2);
});

test('missing options get the defaults, one by one', async () => {
  const a = box();
  let now = 0;
  const one = createNotifier({ clock: () => now, channels: { email: a.channel } });
  await one.notify(alert({ dedupeKey: 'k' }));
  now = 59_999;
  assert.equal(await one.notify(alert({ dedupeKey: 'k' })), 'duplicate');
  now = 60_000;
  assert.equal(await one.notify(alert({ dedupeKey: 'k' })), 'sent');
  assert.equal(a.got[0].from, 'no-reply@example.com');
});

test('changing dedupeMs applies to messages sent before', async () => {
  const a = box();
  let now = 0;
  const one = createNotifier({ clock: () => now, channels: { email: a.channel } });
  await one.notify(alert({ dedupeKey: 'k' }));
  now = 5000;
  one.configure({ dedupeMs: 5000 });
  assert.equal(await one.notify(alert({ dedupeKey: 'k' })), 'sent');
});

test('a failed message is counted and can be sent again', async () => {
  let broken = true;
  const one = createNotifier({
    channels: {
      email: async () => {
        if (broken) throw new Error('down');
      },
    },
  });
  await assert.rejects(one.notify(alert({ dedupeKey: 'k' })), /down/);
  broken = false;
  assert.equal(await one.notify(alert({ dedupeKey: 'k' })), 'sent');
  assert.deepEqual(one.stats(), { sent: 1, duplicates: 0, failed: 1 });
  one.stats().sent = 99;
  assert.equal(one.stats().sent, 1);
});

test('the default notifier reads NOTIFY_SENDER on first use', () => {
  const out = fresh(`
    const p = await import('./src/index.ts');
    process.env.NOTIFY_SENDER = 'late@example.com';
    const from = [];
    p.registerChannel('email', async (d) => { from.push(d.from); });
    process.env.NOTIFY_SENDER = 'too-late@example.com';
    const m = { channel: 'email', to: 'a', template: 'alert' };
    await p.notify(m);
    await p.createNotifier({ channels: { email: async (d) => { from.push(d.from); } } }).notify(m);
    await p.createNotifier({ sender: 'given@example.com', channels: { email: async (d) => { from.push(d.from); } } }).notify(m);
    console.log(from.join(' '));`);
  assert.equal(out, 'late@example.com too-late@example.com given@example.com');
});

test('resetForTests gives the package functions a fresh notifier', async () => {
  const a = box();
  registerChannel('email', a.channel);
  registerTemplate('alert', 'changed');
  configure({ sender: 'set@example.com' });
  await notify(alert({ dedupeKey: 'k' }));
  resetForTests();
  assert.deepEqual(stats(), { sent: 0, duplicates: 0, failed: 0 });
  await assert.rejects(notify(alert()), /Unknown channel/);
  registerChannel('email', a.channel);
  assert.equal(await notify(alert({ dedupeKey: 'k' })), 'sent');
  assert.deepEqual(a.got.map((d) => [d.from, d.body]), [['set@example.com', 'changed'], ['no-reply@example.com', '[warn] x']]);
});

test('resetForTests leaves other notifiers alone', async () => {
  const a = box();
  const one = createNotifier({ sender: 'one@example.com', channels: { email: a.channel } });
  await one.notify(alert({ dedupeKey: 'k' }));
  resetForTests();
  assert.equal(await one.notify(alert({ dedupeKey: 'k' })), 'duplicate');
  await one.notify(alert());
  assert.equal(a.got[1].from, 'one@example.com');
});

test('package functions and instances are separate', async () => {
  const a = box();
  const b = box();
  registerChannel('email', a.channel);
  const one = createNotifier({ channels: { email: b.channel } });
  await notify(alert({ dedupeKey: 'k' }));
  assert.equal(await one.notify(alert({ dedupeKey: 'k' })), 'sent');
  assert.equal(stats().sent, 1);
  await assert.rejects(createNotifier().notify(alert()), /Unknown channel/);
});

test('callers accept a notify function and default to the package one', async () => {
  const a = box();
  const b = box();
  registerChannel('email', a.channel);
  const { notify: send } = createNotifier({ sender: 'one@example.com', channels: { email: b.channel, pager: b.channel } });
  const readers = [{ email: 'r@example.com', name: 'Rae', count: 1 }, { email: 'q@example.com', name: 'Quin', count: 0 }];
  assert.deepEqual(await pkg.sendDigest(readers, '2026-05-01'), ['sent']);
  assert.deepEqual(await (pkg.sendDigest as any)(readers, '2026-05-01', send), ['sent']);
  assert.equal(await (pkg.raiseAlert as any)('page', 'fire', send), 'sent');
  assert.equal(await pkg.raiseAlert('warn', 'smoke'), 'sent');
  assert.deepEqual(a.got.map((d) => d.body), ['Hello Rae, you have 1 new items.', '[warn] smoke']);
  assert.deepEqual(b.got.map((d) => d.body), ['Hello Rae, you have 1 new items.', '[page] fire']);
});

test('callers follow the default notifier after a reset', async () => {
  const a = box();
  registerChannel('email', a.channel);
  await pkg.raiseAlert('warn', 'smoke');
  resetForTests();
  registerChannel('email', a.channel);
  assert.equal(await pkg.raiseAlert('warn', 'smoke'), 'sent');
});
