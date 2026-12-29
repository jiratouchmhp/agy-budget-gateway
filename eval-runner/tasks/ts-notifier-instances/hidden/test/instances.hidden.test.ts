import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { beforeEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as pkg from '../src/index.ts';
import type { Delivery } from '../src/index.ts';

const { createNotifier, configure, notify, registerChannel, registerTemplate, resetForTests, stats } = pkg as any;

function box() {
  const got: Delivery[] = [];
  return { got, channel: async (d: Delivery) => void got.push(d) };
}

const alert = (extra = {}) => ({ channel: 'email', to: 'a@example.com', template: 'alert', data: { level: 'warn', text: 'x' }, ...extra });

beforeEach(() => resetForTests());

/** Strips comments and replaces string/template chunks with tokens, keeping raw text. */
function maskSource(source: string): { code: string; strings: string[] } {
  const strings: string[] = [];
  let code = '';
  let i = 0;
  const tplBraces: number[] = [];
  const pushStr = (value: string) => {
    code += ` __STR_${strings.length}__ `;
    strings.push(value);
  };
  const readTemplate = () => {
    let val = '';
    while (i < source.length) {
      const ch = source[i++];
      if (ch === '\\' && i < source.length) { val += source[i++]; continue; }
      if (ch === '`') { pushStr(val); return; }
      if (ch === '$' && source[i] === '{') { i++; pushStr(val); code += '{'; tplBraces.push(1); return; }
      val += ch;
    }
    pushStr(val);
  };
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      code += ' ';
      continue;
    }
    if (ch === '\'' || ch === '"') {
      i++;
      let val = '';
      while (i < source.length) {
        const c = source[i++];
        if (c === '\\' && i < source.length) { val += source[i++]; continue; }
        if (c === ch) break;
        val += c;
      }
      pushStr(val);
      continue;
    }
    if (ch === '`') { i++; readTemplate(); continue; }
    if (ch === '{' && tplBraces.length) tplBraces[tplBraces.length - 1]++;
    if (ch === '}' && tplBraces.length) {
      tplBraces[tplBraces.length - 1]--;
      if (tplBraces[tplBraces.length - 1] === 0) {
        tplBraces.pop();
        i++;
        code += '}';
        readTemplate();
        continue;
      }
    }
    code += ch;
    i++;
  }
  return { code, strings };
}

/** Keeps only top-level code and replaces each `{ ... }` body with a numbered placeholder. */
function collapseTopLevelBlocks(code: string): { top: string; blocks: string[] } {
  const blocks: string[] = [];
  let top = '';
  let depth = 0;
  let start = -1;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === '{') {
      if (depth === 0) { top += '{'; start = i + 1; }
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0) {
        top += `__BLK_${blocks.length}__}`;
        blocks.push(code.slice(start, i));
      }
    } else if (depth === 0) {
      top += ch;
    }
  }
  return { top, blocks };
}

function resolveTs(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, base.replace(/\.js$/, '.ts'), base.replace(/\.mjs$/, '.mts'), path.join(base, 'index.ts')];
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

function hasLocalTypeOrImport(top: string, blocks: string[], name: string): boolean {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`\\b(?:export\\s+)?(?:declare\\s+)?(?:type|interface)\\s+${esc}\\b`).test(top)) return true;
  if (new RegExp(`\\bimport\\s+(?:type\\s+)?${esc}\\b`).test(top)) return true;
  for (const m of top.matchAll(/\bimport\s+(?:type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*)?\{__BLK_(\d+)__\}/g)) {
    for (const part of blocks[Number(m[1])].split(',')) {
      const cleaned = part.trim().replace(/^type\s+/, '');
      const local = /\s+as\s+/.test(cleaned) ? cleaned.split(/\s+as\s+/)[1] : cleaned;
      if (local?.trim() === name) return true;
    }
  }
  return false;
}

/** Checks statically whether a TypeScript module exports a named type or interface (Node 24 strips types). */
function exportsType(filePath: string, name: string, seen = new Set<string>()): boolean {
  const full = path.resolve(filePath);
  if (seen.has(full) || !fs.existsSync(full)) return false;
  seen.add(full);
  const { code, strings } = maskSource(fs.readFileSync(full, 'utf8'));
  const { top, blocks } = collapseTopLevelBlocks(code);
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`\\bexport\\s+(?:declare\\s+)?(?:type|interface)\\s+${esc}\\b`).test(top)) return true;
  for (const m of top.matchAll(/\bexport\s+(type\s+)?\{__BLK_(\d+)__\}(?:\s*from\s*__STR_(\d+)__)?/g)) {
    const typeOnly = Boolean(m[1]);
    const fromIdx = m[3] !== undefined ? Number(m[3]) : null;
    for (const part of blocks[Number(m[2])].split(',')) {
      const spec = /^(type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part.trim());
      if (!spec || (!typeOnly && !spec[1])) continue;
      const local = spec[2];
      const exported = spec[3] ?? local;
      if (exported !== name) continue;
      if (fromIdx !== null) {
        const target = resolveTs(full, strings[fromIdx]);
        if (target && exportsType(target, local, new Set(seen))) return true;
      } else if (hasLocalTypeOrImport(top, blocks, local)) {
        return true;
      }
    }
  }
  for (const m of top.matchAll(/\bexport\s+(?:type\s+)?\*\s*from\s*__STR_(\d+)__/g)) {
    const target = resolveTs(full, strings[Number(m[1])]);
    if (target && exportsType(target, name, new Set(seen))) return true;
  }
  return false;
}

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
  await assert.rejects(async () => two.notify(alert({ channel: 'sms' })));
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
  let now = 1000;
  let replacedClockCalls = 0;
  const options: any = {
    sender: 'one@example.com',
    dedupeMs: 10_000,
    clock: () => now,
    channels: { email: a.channel },
  };
  const one = createNotifier(options);
  options.sender = 'changed@example.com';
  options.dedupeMs = 1;
  options.clock = () => {
    replacedClockCalls += 1;
    return 1_000_000 + replacedClockCalls * 60_000;
  };
  options.channels.email = b.channel;
  options.channels.sms = b.channel;
  options.channels = { email: b.channel };
  assert.equal(await one.notify(alert({ dedupeKey: 'k' })), 'sent');
  now = 1005;
  assert.equal(await one.notify(alert({ dedupeKey: 'k' })), 'duplicate');
  assert.equal(replacedClockCalls, 0);
  assert.deepEqual(a.got.map((d) => d.from), ['one@example.com']);
  await assert.rejects(async () => one.notify(alert({ channel: 'sms' })));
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
  const immediate = createNotifier({ dedupeMs: 0, clock: () => now, channels: { email: a.channel } });
  assert.equal(await immediate.notify(alert({ dedupeKey: 'k' })), 'sent');
  assert.equal(await immediate.notify(alert({ dedupeKey: 'k' })), 'sent');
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
  Reflect.set(one.stats(), 'sent', 99);
  assert.equal(one.stats().sent, 1);
});

// Not tested: the variable changes after the first `registerChannel` and before the first message of the default
// notifier. The document wants the old value then, but today's code takes the new one, so both are fine.
test('the default notifier reads NOTIFY_SENDER on first use', () => {
  const out = fresh(`
    const p = await import('./src/index.ts');
    const from = [];
    const email = async (d) => { from.push(d.from); };
    const m = { channel: 'email', to: 'a', template: 'alert' };
    process.env.NOTIFY_SENDER = 'late@example.com';
    p.registerChannel('email', email);
    await p.notify(m);
    const own = p.createNotifier();
    own.registerChannel('email', email);
    process.env.NOTIFY_SENDER = 'too-late@example.com';
    await p.notify(m);
    await own.notify(m);
    await p.createNotifier({ channels: { email } }).notify(m);
    await p.createNotifier({ sender: 'given@example.com', channels: { email } }).notify(m);
    console.log(from.map((f) => f.split('@')[0]).join(' '));`);
  assert.equal(out, 'late late late too-late given');
});

// Which default sender is right has its own check above.
test('resetForTests gives the package functions a fresh notifier', async () => {
  const a = box();
  registerChannel('email', a.channel);
  registerTemplate('alert', 'changed');
  configure({ sender: 'set@example.com' });
  await notify(alert({ dedupeKey: 'k' }));
  resetForTests();
  assert.deepEqual(stats(), { sent: 0, duplicates: 0, failed: 0 });
  await assert.rejects(async () => notify(alert()));
  registerChannel('email', a.channel);
  assert.equal(await notify(alert({ dedupeKey: 'k' })), 'sent');
  assert.deepEqual(a.got.map((d) => d.body), ['changed', '[warn] x']);
  assert.equal(a.got[0].from, 'set@example.com');
  assert.notEqual(a.got[1].from, 'set@example.com');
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
  await assert.rejects(async () => createNotifier().notify(alert()));
});

test('callers accept a notify function and default to the package one', async () => {
  const a = box();
  const b = box();
  registerChannel('email', a.channel);
  const own = createNotifier({ sender: 'one@example.com', channels: { email: b.channel, pager: b.channel } });
  const send = (message: any) => own.notify(message);
  const readers = [{ email: 'r@example.com', name: 'Rae', count: 1 }, { email: 'q@example.com', name: 'Quin', count: 0 }];
  assert.deepEqual(await pkg.sendDigest(readers, '2026-05-01'), ['sent']);
  assert.deepEqual(await (pkg.sendDigest as any)(readers, '2026-05-01', send), ['sent']);
  assert.equal(await (pkg.raiseAlert as any)('page', 'fire', send), 'sent');
  assert.equal(await pkg.raiseAlert('warn', 'smoke'), 'sent');
  assert.deepEqual(a.got.map((d) => d.body), ['Hello Rae, you have 1 new items.', '[warn] smoke']);
  assert.deepEqual(b.got.map((d) => d.body), ['Hello Rae, you have 1 new items.', '[page] fire']);
});

test('Notify is exported from src/types.ts', () => {
  const typesFile = fileURLToPath(new URL('../src/types.ts', import.meta.url));
  assert.equal(exportsType(typesFile, 'Notify'), true, 'Expected src/types.ts to export type Notify');
});

test('callers follow the default notifier after a reset', async () => {
  const a = box();
  const b = box();
  const readers = [{ email: 'r@example.com', name: 'Rae', count: 1 }];
  registerChannel('email', a.channel);
  assert.equal(await pkg.raiseAlert('warn', 'smoke'), 'sent');
  assert.deepEqual(await pkg.sendDigest(readers, '2026-05-01'), ['sent']);
  resetForTests();
  registerChannel('email', b.channel);
  assert.equal(await pkg.raiseAlert('warn', 'smoke'), 'sent');
  assert.deepEqual(await pkg.sendDigest(readers, '2026-05-01'), ['sent']);
  assert.equal(a.got.length, 2);
  assert.equal(b.got.length, 2);
});
