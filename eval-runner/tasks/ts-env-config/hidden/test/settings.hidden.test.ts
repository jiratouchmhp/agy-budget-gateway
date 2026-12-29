import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { inspect, parseEnv } from 'node:util';
import { allowOrigin, loadSettings, readWorkerSettings, SettingsError, workerEnv } from '../src/index.ts';

type Env = Record<string, string>;
type Files = { settings: Record<string, object>; [name: string]: object | undefined };

const text = { type: 'text' };
const integer = { type: 'integer' };
const boolean = { type: 'boolean' };
const list = { type: 'list' };
const PRODUCTION = { APP_ENV: 'production' };

/** Loads from a folder of its own, so the rules are checked apart from the files of the service. */
function load({ settings, ...layers }: Files, env: Env = PRODUCTION) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-'));
  const files = { schema: { environments: ['development', 'staging', 'production'], settings }, default: {}, ...layers };
  for (const [name, content] of Object.entries(files)) {
    if (content === undefined) continue;
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(content));
  }
  return loadSettings({ dir, env });
}

/** What a load reports, as "setting: problem". Empty when it works. */
function problems(start: () => unknown): string[] {
  try {
    start();
    return [];
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    return error.problems.map(({ setting, problem }) => `${setting}: ${problem}`);
  }
}

const lines = (settings: { describe(): string }) => settings.describe().trimEnd().split('\n');

test('a variable wins over the files unless it is empty', () => {
  const files = {
    settings: { 'http.port': { ...integer, variable: 'PORT' }, 'log.level': text, 'mail.sandbox': boolean, 'mail.copies': list },
    default: { '//': 'For everybody.', http: { port: 8080 }, log: { level: 'info' }, mail: { sandbox: true, copies: ['a@example.com'] } },
    production: { http: { '//': 'Behind the proxy.', port: 80 }, log: { level: 'warn' } },
  };
  const all = (env: Env) => {
    const settings = load(files, env);
    return Object.keys(files.settings).map((name) => settings.get(name));
  };
  const filled = { PORT: '81', LOG_LEVEL: 'error', MAIL_SANDBOX: 'false', MAIL_COPIES: 'b@example.com' };
  assert.deepEqual(all({ ...PRODUCTION, ...filled }), [81, 'error', false, ['b@example.com']]);
  const empty = { PORT: '', LOG_LEVEL: '', MAIL_SANDBOX: '', MAIL_COPIES: '', MAIL_COPIES_ADD: '' };
  assert.deepEqual(all({ ...PRODUCTION, ...empty }), [80, 'warn', true, ['a@example.com']]);
  assert.deepEqual(all({ ...empty, APP_ENV: '' }), [8080, 'info', true, ['a@example.com']]);
});

test('a list replaces the earlier one or is added to it', () => {
  const settings = { 'mail.copies': list };
  const files = { settings, default: { mail: { copies: ['a', 'b'] } } };
  const copies = (production: object, env: Env = {}) => load({ ...files, production }, { ...PRODUCTION, ...env }).get('mail.copies');
  assert.deepEqual(copies({ mail: { copies: ['c'] } }), ['c']);
  assert.deepEqual(copies({ mail: { 'copies+': ['c', 'd'] } }), ['a', 'b', 'c', 'd']);
  assert.deepEqual(copies({ mail: { 'copies+': ['d'], copies: ['c'] } }), ['c', 'd']);
  assert.deepEqual(copies({ mail: { copies: null, 'copies+': ['c'] } }), ['c']);
  assert.deepEqual(copies({ mail: { 'copies+': ['c'], copies: null } }), ['c']);
  assert.deepEqual(copies({ mail: { 'copies+': ['c'] } }, { MAIL_COPIES: ' x , y,,' }), ['x', 'y']);
  assert.deepEqual(copies({ mail: { 'copies+': ['c'] } }, { MAIL_COPIES_ADD: 'x, y' }), ['a', 'b', 'c', 'x', 'y']);
  assert.deepEqual(copies({}, { MAIL_COPIES: 'x', MAIL_COPIES_ADD: 'y' }), ['x', 'y']);
  assert.deepEqual(load({ settings, production: { mail: { 'copies+': ['c'] } } }).get('mail.copies'), ['c']);
});

test('entries can be added to a list that comes from another setting', () => {
  const files = {
    settings: { 'http.origins': list, 'http.adminOrigins': list },
    default: { http: { origins: ['https://a.example.com', 'https://b.example.com'], adminOrigins: '${http.origins}' } },
    production: { http: { 'adminOrigins+': ['https://admin.example.com'] } },
  };
  const both = (env: Env) => {
    const settings = load(files, { ...PRODUCTION, ...env });
    return [settings.get('http.origins'), settings.get('http.adminOrigins')];
  };
  const origins = ['https://a.example.com', 'https://b.example.com'];
  assert.deepEqual(both({}), [origins, [...origins, 'https://admin.example.com']]);
  assert.deepEqual(both({ HTTP_ORIGINS_ADD: 'https://c.example.com', HTTP_ADMIN_ORIGINS_ADD: 'https://d.example.com' }), [
    [...origins, 'https://c.example.com'],
    [...origins, 'https://c.example.com', 'https://admin.example.com', 'https://d.example.com'],
  ]);
});

test('null takes away a value or a whole group', () => {
  const settings = load(
    {
      settings: { 'http.port': integer, 'mail.host': text, 'mail.from': text, 'mail.copies': list, 'mail.sandbox': boolean },
      default: { http: { port: 80 }, mail: { host: 'smtp.internal', from: 'a@example.com', copies: ['b@example.com'], sandbox: true } },
      production: { http: { port: null }, mail: null },
    },
    { ...PRODUCTION, MAIL_FROM: 'c@example.com', MAIL_COPIES_ADD: 'd@example.com' },
  );
  assert.equal(settings.get('http.port'), undefined);
  assert.equal(settings.get('mail.host'), undefined);
  assert.equal(settings.get('mail.sandbox'), undefined);
  assert.equal(settings.get('mail.from'), 'c@example.com');
  assert.deepEqual(settings.get('mail.copies'), ['d@example.com']);
});

test('text from variables is read strictly by type', () => {
  const files = { settings: { 'http.port': integer, 'mail.sandbox': boolean, 'mail.footer': text }, default: { http: { port: 1 }, mail: { sandbox: true } } };
  assert.equal(load(files, { HTTP_PORT: '-12' }).get('http.port'), -12);
  assert.equal(load(files, { HTTP_PORT: '0' }).get('http.port'), 0);
  assert.equal(load(files, { MAIL_SANDBOX: 'false' }).get('mail.sandbox'), false);
  assert.equal(load(files, { MAIL_FOOTER: ' 080 ' }).get('mail.footer'), ' 080 ');
  for (const HTTP_PORT of ['80x', '1e3', ' 80', '8.5', '0x50']) {
    assert.deepEqual(problems(() => load(files, { HTTP_PORT })), ['http.port: wrong type'], HTTP_PORT);
  }
  for (const MAIL_SANDBOX of ['yes', '1', 'TRUE', 'off']) {
    assert.deepEqual(problems(() => load(files, { MAIL_SANDBOX })), ['mail.sandbox: wrong type'], MAIL_SANDBOX);
  }
  const wrongFile = { ...files, default: { http: { port: '80' }, mail: { sandbox: 'true' } } };
  assert.deepEqual(problems(() => load(wrongFile, {})), ['http.port: wrong type', 'mail.sandbox: wrong type']);
  const wrongJsonTypes = {
    settings: { 'http.port': integer, 'mail.copies': list, 'mail.extra': list },
    default: { http: { port: 8.5 }, mail: { copies: ['a', 1], 'extra+': [true] } },
  };
  assert.deepEqual(problems(() => load(wrongJsonTypes, {})), [
    'http.port: wrong type',
    'mail.copies: wrong type',
    'mail.extra: wrong type',
  ]);
});

test('references follow the final values and keep the type', () => {
  const settings = load(
    {
      settings: {
        'backup.hosts': list, 'backup.port': integer, 'backup.tls': boolean, 'backup.url': text,
        'database.host': text, 'database.port': integer, 'database.tls': boolean, 'database.url': text,
      },
      default: {
        backup: { hosts: ['${database.host}', 'spare.internal'], port: '${database.port}', tls: '${database.tls}', url: '${database.url}?copy' },
        database: { host: 'localhost', port: 5432, tls: true, url: 'db://${database.host}:${database.port}/booking' },
      },
      production: { database: { host: 'db.internal' } },
    },
    { ...PRODUCTION, DATABASE_PORT: '6000', DATABASE_TLS: 'false' },
  );
  assert.equal(settings.get('database.url'), 'db://db.internal:6000/booking');
  assert.equal(settings.get('backup.url'), 'db://db.internal:6000/booking?copy');
  assert.equal(settings.get('backup.port'), 6000);
  assert.equal(settings.get('backup.tls'), false);
  assert.deepEqual(settings.get('backup.hosts'), ['db.internal', 'spare.internal']);
});

test('text from a variable is never searched for references', () => {
  const token = 'a${service.name}b$${c}d${';
  const settings = load(
    {
      settings: { 'alerts.test': text, 'alerts.token': text, 'alerts.webhook': text, 'mail.footer': list, 'mail.price': text, 'service.name': text },
      default: {
        alerts: { test: '${alerts.webhook}/test', webhook: 'https://chat.example.com/${alerts.token}' },
        mail: { footer: ['Sent by ${service.name}'], price: 'Costs $${amount}' },
        service: { name: 'booking' },
      },
    },
    { ALERTS_TOKEN: token, MAIL_FOOTER_ADD: 'Write ${service.name} for the name' },
  );
  assert.equal(settings.get('alerts.token'), token);
  assert.equal(settings.get('alerts.webhook'), `https://chat.example.com/${token}`);
  assert.equal(settings.get('alerts.test'), `https://chat.example.com/${token}/test`);
  assert.deepEqual(settings.get('mail.footer'), ['Sent by booking', 'Write ${service.name} for the name']);
  assert.equal(settings.get('mail.price'), 'Costs ${amount}');
});

test('all problems are reported together', () => {
  const files = {
    settings: {
      'session.key': { ...text, requiredIn: ['production'] }, 'mail.sandbox': boolean, 'mail.from': text, 'mail.port': integer,
      'http.port': integer, 'alerts.webhook': text, 'alerts.token': text,
    },
    default: {
      // The port has a problem of its own, but so has this reference to a name that does not exist.
      mail: { from: 'booking-${http.port}@${mail.nobody}', port: 'from the provider', sandbox: 'false' },
      http: { port: 80 },
      alerts: { webhook: 'https://chat.example.com/${alerts.token}' },
    },
    // The port of the mail server is fine in the end, so it is not a problem.
    production: { http: { '//': 'Seconds.', timeout: 30 }, mail: { port: 25 } },
  };
  assert.deepEqual(problems(() => load(files, { ...PRODUCTION, HTTP_PORT: 'abc' })), [
    'alerts.webhook: bad reference',
    'http.port: wrong type',
    'http.timeout: unknown',
    'mail.from: bad reference',
    'mail.sandbox: wrong type',
    'session.key: missing',
  ]);
  assert.deepEqual(problems(() => load(files, { APP_ENV: 'prod' })), ['APP_ENV: unknown']);
  // Priority: circle beats bad reference, and bad reference beats wrong type.
  assert.deepEqual(
    problems(() =>
      load({
        settings: { 'http.port': integer, 'links.a': text, 'links.b': text },
        default: { http: { port: '${no.such}x' }, links: { a: '${links.b} ${no.such}', b: '${links.a}' } },
      }),
    ),
    ['http.port: bad reference', 'links.a: circle', 'links.b: circle'],
  );
});

test('a setting is not listed for the problem of another one', () => {
  const files = {
    settings: {
      'alerts.test': text, 'alerts.webhook': { ...text, requiredIn: ['production'] }, 'alerts.token': { ...text, requiredIn: ['production'] },
      'metrics.port': integer, 'http.port': integer,
    },
    default: {
      alerts: { test: '${alerts.webhook}/test', webhook: 'https://chat.example.com/${alerts.token}' },
      metrics: { port: '${http.port}' },
      http: { port: 80 },
    },
  };
  assert.deepEqual(problems(() => load(files, { ...PRODUCTION, HTTP_PORT: 'abc' })), ['alerts.token: missing', 'http.port: wrong type']);
  assert.equal(load(files, { ...PRODUCTION, ALERTS_TOKEN: 't' }).get('alerts.test'), 'https://chat.example.com/t/test');
});

test('a circle is reported for every setting in it and no other', () => {
  const files = {
    settings: { 'links.about': text, 'links.shop': text, 'links.help': text, 'links.terms': text, 'links.self': text },
    default: { links: { about: '${links.shop}/about', shop: '${links.help}/shop', help: '${links.terms}/help', terms: 'https://example.com', self: 'x' } },
    production: { links: { terms: '${links.shop}/terms', self: '${links.self}/y' } },
  };
  assert.deepEqual(problems(() => load(files)), ['links.help: circle', 'links.self: circle', 'links.shop: circle', 'links.terms: circle']);
  assert.equal(load(files, {}).get('links.about'), 'https://example.com/help/shop/about');
  const settings = load(files, { ...PRODUCTION, LINKS_HELP: 'https://help.example.com', LINKS_SELF: 'z' });
  assert.equal(settings.get('links.terms'), 'https://help.example.com/shop/terms');
});

test('a secret from a file does not count where it is required', () => {
  const required = { secret: true, requiredIn: ['production'] };
  const files = {
    settings: { 'session.key': { ...text, ...required }, 'session.oldKeys': { ...list, ...required } },
    default: { session: { key: 'development', oldKeys: ['development-old'] } },
    production: { session: { key: 'in-the-file' } },
  };
  assert.deepEqual(problems(() => load(files)), ['session.key: missing', 'session.oldKeys: missing']);
  const settings = load(files, { ...PRODUCTION, SESSION_KEY: 'real', SESSION_OLD_KEYS_ADD: 'real-old' });
  assert.equal(settings.get('session.key'), 'real');
  assert.deepEqual(settings.get('session.oldKeys'), ['real-old']);
  const development = load(files, { SESSION_OLD_KEYS_ADD: 'mine' });
  assert.equal(development.get('session.key'), 'development');
  assert.deepEqual(development.get('session.oldKeys'), ['development-old', 'mine']);
  // Removing without an earlier env list leaves a required secret missing, not empty.
  assert.deepEqual(problems(() => load(files, { ...PRODUCTION, SESSION_KEY: 'real', SESSION_OLD_KEYS_REMOVE: 'development-old' })), [
    'session.oldKeys: missing',
  ]);
  assert.deepEqual(load(files, { SESSION_OLD_KEYS_REMOVE: 'development-old' }).get('session.oldKeys'), []);
  // File entries of a requiredIn secret are ignored even when they have wrong types, bad references, or cycles.
  const invalidFiles = {
    settings: {
      'session.badType': { ...text, ...required },
      'session.badRef': { ...text, ...required },
      'session.cycle': { ...text, ...required },
      'session.other': text,
      'session.keys': { ...list, ...required },
    },
    default: {
      session: { badType: 123, badRef: '${no.such}', cycle: '${session.other}', other: '${session.cycle}', 'keys+': ['${no.such}'] },
    },
  };
  assert.deepEqual(problems(() => load(invalidFiles)), [
    'session.badRef: missing',
    'session.badType: missing',
    'session.cycle: missing',
    'session.keys: missing',
  ]);
  const supplied = load(invalidFiles, {
    ...PRODUCTION,
    SESSION_BAD_TYPE: 'ok',
    SESSION_BAD_REF: 'ref',
    SESSION_CYCLE: 'done',
    SESSION_KEYS_ADD: 'k1',
  });
  assert.equal(supplied.get('session.badType'), 'ok');
  assert.equal(supplied.get('session.badRef'), 'ref');
  assert.equal(supplied.get('session.cycle'), 'done');
  assert.equal(supplied.get('session.other'), 'done');
  assert.deepEqual(supplied.get('session.keys'), ['k1']);
  assert.deepEqual(problems(() => load(invalidFiles, {})), [
    'session.badRef: bad reference',
    'session.badType: wrong type',
    'session.cycle: circle',
    'session.keys: bad reference',
    'session.other: circle',
  ]);
});

/** The token is part of three other settings. The password is also the name of the database. */
const withSecrets = {
  settings: {
    'http.port': integer, 'http.origins': list, 'mail.sandbox': boolean, 'mail.server': text,
    'mail.password': { ...text, secret: true }, 'database.name': text, 'database.password': { ...text, secret: true },
    'alerts.webhook': text, 'alerts.token': { ...text, secret: true }, 'alerts.test': text, 'alerts.addresses': list,
  },
  default: {
    http: { port: 8080, origins: ['https://a.example.com', 'https://b.example.com'] },
    mail: { sandbox: true, server: 'smtp://${alerts.token}@smtp.internal' },
    database: { name: 'booking' },
    alerts: {
      webhook: 'https://chat.example.com/${alerts.token}',
      test: '${alerts.webhook}/test',
      addresses: ['https://example.com'],
    },
  },
  production: { mail: { server: 'smtp://smtp.internal' }, alerts: { 'addresses+': ['https://chat.example.com/${alerts.token}'] } },
};
const SECRET_ENV = { ...PRODUCTION, ALERTS_TOKEN: 'tok-123', DATABASE_PASSWORD: 'booking' };

test('the log text hides everything made with a secret and nothing else', () => {
  assert.deepEqual(lines(load(withSecrets, SECRET_ENV)), [
    'alerts.addresses = ***',
    'alerts.test = ***',
    'alerts.token = ***',
    'alerts.webhook = ***',
    'database.name = booking',
    'database.password = ***',
    'http.origins = ["https://a.example.com","https://b.example.com"]',
    'http.port = 8080',
    'mail.password = (not set)',
    'mail.sandbox = true',
    'mail.server = smtp://smtp.internal',
  ]);
  const extra = load(
    {
      settings: {
        'a.token': { ...text, secret: true },
        'b.opt': { ...text, secret: true },
        'c.empty': { ...text, secret: true },
        'd.bySecret': list,
        'e.droppedSecret': list,
        'f.byEnv': list,
        'g.emptied': list,
        'h.replaced': list,
        'i.removedNothing': list,
        'i.removedThenAdded': list,
        'j.fallbackUnset': text,
        'k.fallbackEmpty': text,
        'l.removedFallback': list,
        'm.checked': { ...text, requiredWhen: { 'a.token': 'tok-123' } },
        'n.unusedFallback': text,
        'o.usedFallback': text,
        'p.region': { ...text, secret: true },
        'p.regionUnset': { ...text, secret: true },
        'p.epEu1': text,
        'p.epEu2': text,
        'p.dynHit': text,
        'p.dynFallback': text,
      },
      default: {
        c: { empty: '' },
        d: { bySecret: ['a', 'b'] },
        e: { droppedSecret: ['${a.token}', 'b'] },
        f: { byEnv: ['${a.token}', 'b'] },
        g: { emptied: ['${a.token}'] },
        h: { replaced: ['a'] },
        j: { fallbackUnset: 'hello-${b.opt??guest}' },
        k: { fallbackEmpty: 'hello-${c.empty??guest}' },
        l: { removedFallback: ['a', 'guest'] },
        m: { checked: 'visible' },
        n: { unusedFallback: '${m.checked??${a.token}}' },
        o: { usedFallback: '${b.opt??${a.token}}' },
        p: { epEu1: 'https://eu1.internal', dynHit: '${p.${p.region}}', dynFallback: '${p.${p.regionUnset}??fallback}' },
      },
      production: {
        d: { 'bySecret-': ['${a.token}'] },
        e: { 'droppedSecret-': ['${a.token}'] },
        g: { 'emptied-': ['${a.token}'] },
        h: { 'replaced-': ['${a.token}'] },
        i: { 'removedNothing-': ['${a.token}'], 'removedThenAdded-': ['${a.token}'] },
        l: { 'removedFallback-': ['${b.opt??guest}'] },
      },
    },
    { ...PRODUCTION, A_TOKEN: 'tok-123', F_BY_ENV_REMOVE: 'tok-123', H_REPLACED: 'clean', I_REMOVED_THEN_ADDED_ADD: 'public', P_REGION: 'epEu1', P_REGION_UNSET: 'epEu2' },
  );
  assert.deepEqual(lines(extra), [
    'a.token = ***',
    'b.opt = (not set)',
    'c.empty = ***',
    'd.bySecret = ***',
    'e.droppedSecret = ***',
    'f.byEnv = ***',
    'g.emptied = ***',
    'h.replaced = ["clean"]',
    'i.removedNothing = (not set)',
    'i.removedThenAdded = ***',
    'j.fallbackUnset = hello-guest',
    'k.fallbackEmpty = ***',
    'l.removedFallback = ["a"]',
    'm.checked = visible',
    'n.unusedFallback = visible',
    'o.usedFallback = ***',
    'p.dynFallback = ***',
    'p.dynHit = ***',
    'p.epEu1 = https://eu1.internal',
    'p.epEu2 = (not set)',
    'p.region = ***',
    'p.regionUnset = ***',
  ]);
});

test('secrets stay out of JSON, inspect and errors', () => {
  const settings = load(withSecrets, SECRET_ENV);
  assert.equal(settings.get('alerts.token'), 'tok-123');
  for (const shown of [JSON.stringify(settings), inspect(settings), inspect(settings, { depth: 10 })]) {
    assert.equal(String(shown).includes('tok-123'), false, shown);
  }
  const wrong = {
    settings: { ...withSecrets.settings, 'door.code': { ...integer, secret: true }, 'http.port': integer },
    default: { ...withSecrets.default, http: { port: '${alerts.token}' } },
  };
  assert.throws(
    () => load(wrong, { ...SECRET_ENV, DOOR_CODE: '47x11' }),
    (error: Error) => {
      assert.ok(error instanceof SettingsError);
      const shown = [error, error.stack, JSON.stringify(error), inspect(error, { depth: 10 })].join('\n');
      assert.equal(shown.includes('47x11') || shown.includes('tok-123'), false, shown);
      return true;
    },
  );
});

test('a caller can change a list without changing the settings', () => {
  const allowed = ['https://status.example.com'];
  const settings = load({
    settings: { 'http.publicUrl': text, 'http.allowedOrigins': list },
    default: { http: { publicUrl: 'https://booking.example.com/start', allowedOrigins: allowed } },
  });
  settings.get<string[]>('http.allowedOrigins').push('https://bad.example.com');
  for (let request = 0; request < 3; request += 1) {
    assert.equal(allowOrigin(settings, 'https://booking.example.com'), 'https://booking.example.com');
    assert.equal(allowOrigin(settings, 'https://bad.example.com'), null);
  }
  assert.deepEqual(settings.get('http.allowedOrigins'), allowed);
});

test('the export worker gets the same settings', () => {
  const settings = load(withSecrets, SECRET_ENV);
  const env = workerEnv(settings);
  for (const [name, value] of Object.entries(env)) assert.equal(typeof value, 'string', name);
  const there = readWorkerSettings({ ...env });
  for (const name of Object.keys(withSecrets.settings)) assert.deepEqual(there.get(name), settings.get(name), name);
  assert.deepEqual(lines(there), lines(settings));
  for (const shown of [JSON.stringify(there), inspect(there), inspect(there, { depth: 10 })]) {
    assert.equal(String(shown).includes('tok-123'), false, shown);
  }
  there.get<string[]>('http.origins').push('https://bad.example.com');
  assert.deepEqual(there.get('http.origins'), ['https://a.example.com', 'https://b.example.com']);
  const again = readWorkerSettings({ ...workerEnv(there) });
  for (const name of Object.keys(withSecrets.settings)) assert.deepEqual(again.get(name), settings.get(name), name);
  assert.deepEqual(lines(again), lines(settings));

  // The worker runs as a separate process, so workerEnv must carry everything without sharing memory.
  const settingNames = Object.keys(withSecrets.settings);
  const pkgDir = path.join(import.meta.dirname, '..');
  const entryUrl = pathToFileURL(path.join(pkgDir, 'src', 'index.ts')).href;
  const script = [
    'import { inspect } from "node:util";',
    'const { readWorkerSettings, workerEnv } = await import(process.argv[1]);',
    'const names = JSON.parse(process.argv[2]);',
    'const there = readWorkerSettings({ ...process.env });',
    'const values = names.map((name) => { const v = there.get(name); return v === undefined ? { set: false } : { set: true, value: v }; });',
    'const leaked = [JSON.stringify(there), inspect(there), inspect(there, { depth: 10 })].some((s) => String(s).includes("tok-123"));',
    'there.get("http.origins").push("https://bad.example.com");',
    'process.stdout.write(JSON.stringify({ values, described: there.describe(), leaked, origins: there.get("http.origins"), nextEnv: workerEnv(there) }));',
  ].join('\n');
  const child = JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', script, entryUrl, JSON.stringify(settingNames)], {
      cwd: pkgDir,
      env: { ...env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
    }),
  );
  assert.deepEqual(
    child.values,
    settingNames.map((name) => {
      const value: unknown = settings.get(name);
      return value === undefined ? { set: false } : { set: true, value };
    }),
  );
  assert.deepEqual(child.described.trimEnd().split('\n'), lines(settings));
  assert.equal(child.leaked, false);
  assert.deepEqual(child.origins, ['https://a.example.com', 'https://b.example.com']);
  const roundTrip = readWorkerSettings({ ...child.nextEnv });
  for (const name of settingNames) assert.deepEqual(roundTrip.get(name), settings.get(name), name);
  assert.deepEqual(lines(roundTrip), lines(settings));
});

const root = path.join(import.meta.dirname, '..');
const SECRETS = { DATABASE_PASSWORD: 'db-pass', MAIL_PASSWORD: 'mail-pass', ALERTS_TOKEN: 'alert-token', SESSION_KEY: 'session-key' };

/** An environment of the service with the files in config/ and deploy/, as the platform starts it. */
function start(environment: string, extra: Env = environment === 'development' ? {} : SECRETS) {
  const file = path.join(root, 'deploy', `${environment}.env`);
  const deployed = environment === 'development' ? {} : parseEnv(fs.readFileSync(file, 'utf8'));
  return loadSettings({ dir: path.join(root, 'config'), env: { APP_ENV: environment, ...deployed, ...extra } });
}

test('staging and production allow the same websites as today', () => {
  const allowed = (environment: string) => [...start(environment).get<string[]>('http.allowedOrigins')].sort();
  assert.deepEqual(allowed('staging'), ['https://preview.example.com', 'https://status.example.com']);
  assert.deepEqual(allowed('production'), ['https://agents.example.com', 'https://partners.example.com', 'https://status.example.com']);
});

test('production keeps its database pool', () => {
  assert.equal(start('production').get('database.poolSize'), 40);
});

test('production keeps its file store', () => {
  assert.equal(start('production').get('storage.bucket'), 'booking-uploads-eu-1');
});

test('staging keeps mail in the sandbox', () => {
  assert.equal(start('staging').get('mail.sandbox'), true);
});

test('staging keeps its request limit', () => {
  assert.equal(start('staging').get('http.rateLimit'), 120);
});

test('staging still pages nobody', () => {
  // Today the address is an empty text. No value at all has the same effect.
  assert.equal(start('staging').get('alerts.pager') || '', '');
});

test('the two planned changes are made', () => {
  for (const environment of ['staging', 'production']) {
    assert.equal(start(environment).get('alerts.webhook'), 'https://chat.example.com/hooks/alert-token');
  }
  assert.equal(start('development').get('alerts.webhook'), undefined);
  assert.deepEqual(start('staging').get('reports.recipients'), ['staging-reports@example.com']);
});

test('everything else keeps its value', () => {
  const everywhere = { 'http.timeoutSeconds': 10, 'database.name': 'booking', 'mail.from': 'Booking <booking@example.com>' };
  const expected = {
    development: {
      ...everywhere, region: 'eu-1', 'http.port': 8080, 'http.publicUrl': 'http://localhost:8080', 'http.rateLimit': 120,
      'http.allowedOrigins': ['https://status.example.com'], 'database.host': 'localhost', 'database.poolSize': 5,
      'database.password': 'development', 'storage.bucket': 'booking-uploads-eu-1', 'mail.sandbox': true,
      'mail.password': 'development', 'alerts.pager': 'oncall@example.com', 'reports.recipients': ['finance@example.com'],
      'session.key': 'development',
    },
    staging: {
      ...everywhere, region: 'eu-1', 'http.port': 3000, 'http.publicUrl': 'https://staging.example.com',
      'database.host': 'db.staging.internal', 'database.poolSize': 5, 'storage.bucket': 'booking-uploads-eu-1',
    },
    production: {
      ...everywhere, region: 'eu-2', 'http.port': 3000, 'http.publicUrl': 'https://booking.example.com', 'http.rateLimit': 120,
      'database.host': 'db.production.internal', 'mail.sandbox': false, 'alerts.pager': 'oncall@example.com',
      'reports.recipients': ['finance@example.com'],
    },
  };
  for (const [environment, values] of Object.entries(expected)) {
    const settings = start(environment);
    for (const [name, value] of Object.entries(values)) assert.deepEqual(settings.get(name), value, `${environment} ${name}`);
  }
});

test('every password, key and token is required and hidden', () => {
  const names = ['alerts.token', 'database.password', 'mail.password', 'session.key'];
  for (const environment of ['staging', 'production']) {
    assert.deepEqual(problems(() => start(environment, {})), names.map((name) => `${name}: missing`), environment);
    const shown = lines(start(environment));
    for (const name of names) assert.ok(shown.includes(`${name} = ***`), `${environment} ${name}`);
  }
  const shown = lines(start('development'));
  for (const name of ['database.password', 'mail.password', 'session.key']) assert.ok(shown.includes(`${name} = ***`), name);
  assert.deepEqual(problems(() => start('development', { MAIL_SANDBOX: 'false' })), ['mail.password: missing']);
  assert.equal(start('development', { MAIL_SANDBOX: 'false', MAIL_PASSWORD: 'real' }).get('mail.password'), 'real');
});

test('entries can be removed from a list in layer order', () => {
  const settings = {
    'http.retired': text,
    'http.origins': list,
    'http.adminOrigins': list,
    'mail.copies': list,
    'mail.from': text,
    'mail.empty': list,
    'mail.none': { ...list, requiredIn: ['production'] },
  };
  const loaded = load(
    {
      settings: {
        'http.retired': text,
        'http.origins': list,
        'http.adminOrigins': list,
        'mail.copies': list,
        'mail.same': list,
        'mail.empty': list,
        'mail.cleared': list,
        'mail.literal': list,
      },
      default: {
        http: { retired: 'old', origins: ['a', 'b', 'a'], adminOrigins: '${http.origins}' },
        mail: { copies: ['x', 'y'], empty: ['only'], cleared: ['keep'], literal: ['a', 'old', '$${http.retired}'] },
      },
      production: {
        http: { 'origins+': ['c'], 'adminOrigins-': ['${http.retired}', 'b'] },
        mail: {
          'copies-': ['x'],
          'same-': ['b'],
          'same+': ['b', 'c'],
          same: ['a', 'b'],
          'empty-': ['only'],
          'cleared-': ['keep'],
          cleared: null,
        },
      },
    },
    {
      ...PRODUCTION,
      HTTP_RETIRED: 'a',
      HTTP_ADMIN_ORIGINS_ADD: 'a, d',
      HTTP_ADMIN_ORIGINS_REMOVE: 'd',
      MAIL_COPIES_ADD: 'x, z',
      MAIL_COPIES_REMOVE: 'z',
      MAIL_LITERAL_REMOVE: '${http.retired}',
    },
  );
  // Referenced list is untouched; derived list runs base -> prod "-" -> env "_ADD" -> env "_REMOVE".
  assert.deepEqual(loaded.get('http.origins'), ['a', 'b', 'a', 'c']);
  assert.deepEqual(loaded.get('http.adminOrigins'), ['c', 'a']);
  // Entry removed in production.json can be added back in env; same-layer order is plain -> + -> -.
  assert.deepEqual(loaded.get('mail.copies'), ['y', 'x']);
  assert.deepEqual(loaded.get('mail.same'), ['a', 'c']);
  // Emptying an existing list leaves [], while clearing + removing leaves undefined.
  assert.deepEqual(loaded.get('mail.empty'), []);
  assert.equal(loaded.get('mail.cleared'), undefined);
  // _REMOVE is never searched for references.
  assert.deepEqual(loaded.get('mail.literal'), ['a', 'old']);

  // Without an earlier list, "-" leaves a required setting missing, yet still checks refs, types, circles and unknown keys.
  assert.deepEqual(
    problems(() =>
      load({
        settings: { ...settings, 'mail.badRef': list, 'mail.badType': list, 'mail.loop': list },
        production: {
          mail: {
            'none-': ['ghost'],
            'from+': ['x'],
            'from-': ['x'],
            'badRef-': ['${no.such}'],
            'badType-': 'not-a-list',
            'loop-': ['${mail.loop}'],
          },
        },
      }),
    ),
    ['mail.badRef: bad reference', 'mail.badType: wrong type', 'mail.from+: unknown', 'mail.from-: unknown', 'mail.loop: circle', 'mail.none: missing'],
  );
});

test('a conditional rule follows final values and problem rules', () => {
  const files = {
    settings: {
      'mail.sandbox': boolean,
      'mail.mode': text,
      'mail.tags': list,
      'mail.host': { ...text, requiredWhen: { 'mail.sandbox': false, 'mail.mode': 'live' } },
      'mail.tagKey': { ...text, requiredWhen: { 'mail.tags': ['a', 'b'] } },
      'mail.relay': { ...text, requiredIn: ['production'], requiredWhen: { 'mail.sandbox': false } },
      'mail.always': { ...text, requiredWhen: { 'mail.sandbox': false } },
      'flag.source': boolean,
    },
    default: { flag: { source: false }, mail: { sandbox: '${flag.source}', mode: 'test', tags: ['b', 'a'] } },
  };
  // In development, mode is "test" and tags are in the wrong order, so neither conditional rule triggers.
  assert.equal(load(files, { APP_ENV: 'development', MAIL_ALWAYS: 'yes', MAIL_RELAY: 'r' }).get('mail.host'), undefined);
  // Overriding mail.sandbox to true via env clears mail.always and mail.relay in development as well.
  assert.equal(load(files, { APP_ENV: 'development', MAIL_SANDBOX: 'true' }).get('mail.always'), undefined);
  // Flipping mode to "live" and matching list order triggers both (and unset flag does not match false).
  assert.deepEqual(
    problems(() => load(files, { APP_ENV: 'development', MAIL_MODE: 'live', MAIL_TAGS: 'a, b', MAIL_RELAY: 'r' })),
    ['mail.always: missing', 'mail.host: missing', 'mail.tagKey: missing'],
  );
  assert.deepEqual(
    problems(() => load({ ...files, production: { flag: { source: null } } }, { ...PRODUCTION, MAIL_RELAY: 'r' })),
    ['mail.sandbox: bad reference'],
  );
  assert.deepEqual(
    problems(() =>
      load({
        settings: { 'a.flag': boolean, 'a.need': { ...text, requiredWhen: { 'a.flag': false } } },
        default: {},
      }),
    ),
    [],
  );
  // When mail.sandbox has a problem, mail.always is suppressed, while mail.relay still reports missing via requiredIn.
  assert.deepEqual(
    problems(() => load(files, { ...PRODUCTION, MAIL_SANDBOX: 'maybe', MAIL_MODE: 'live' })),
    ['mail.relay: missing', 'mail.sandbox: wrong type'],
  );
  // requiredWhen is only checked when needed: a non-secret that already has a value does not circle.
  const alreadySet = load({
    settings: { 'a.one': { ...text, requiredWhen: { 'a.two': 'x' } }, 'a.two': text },
    default: { a: { one: 'y', two: '${a.one}' } },
  });
  assert.equal(alreadySet.get('a.one'), 'y');
  assert.equal(alreadySet.get('a.two'), 'y');

  // Circles through an active requiredWhen and references report every setting in the circle and no other.
  assert.deepEqual(
    problems(() =>
      load({
        settings: {
          'a.lead': text,
          'a.one': { ...text, requiredWhen: { 'a.two': 'x' } },
          'a.two': text,
          'a.bad': { ...text, requiredWhen: { 'no.such': true } },
        },
        default: { a: { lead: '${a.one??z}', two: '${a.one??x}' } },
      }),
    ),
    ['a.bad: bad reference', 'a.one: circle', 'a.two: circle'],
  );

  // If one entry in requiredWhen already does not match, a failing sibling does not block the setting or hide its unset state.
  assert.deepEqual(
    problems(() =>
      load(
        {
          settings: {
            'a.bad': boolean,
            'a.mode': text,
            'a.opt': { ...text, requiredWhen: { 'a.bad': true, 'a.mode': 'live' } },
            'a.ref': text,
          },
          default: { a: { mode: 'test', ref: '${a.opt}' } },
        },
        { A_BAD: 'nope' },
      ),
    ),
    ['a.bad: wrong type', 'a.ref: bad reference'],
  );
  // A mismatching sibling also prevents a circle through the other entry.
  const noCircle = load({
    settings: {
      'a.mode': text,
      'a.opt': { ...text, requiredWhen: { 'a.two': 'x', 'a.mode': 'live' } },
      'a.two': text,
    },
    default: { a: { mode: 'test', two: '${a.opt??x}' } },
  });
  assert.equal(noCircle.get('a.opt'), undefined);
  assert.equal(noCircle.get('a.two'), 'x');

  // An unknown setting in requiredWhen still reports bad reference even when another entry does not match.
  assert.deepEqual(
    problems(() =>
      load({
        settings: {
          'mail.mode': text,
          'a.badFirst': { ...text, requiredWhen: { 'no.such': true, 'mail.mode': 'live' } },
          'a.badSecond': { ...text, requiredWhen: { 'mail.mode': 'live', 'no.such': true } },
        },
        default: { mail: { mode: 'test' } },
      }),
    ),
    ['a.badFirst: bad reference', 'a.badSecond: bad reference'],
  );
});

test('a secret required by a condition ignores files', () => {
  const files = {
    settings: {
      'flag.raw': boolean,
      'flag.live': boolean,
      'auth.key': { ...text, secret: true, requiredWhen: { 'flag.live': true } },
      'auth.keys': { ...list, secret: true, requiredWhen: { 'flag.live': true } },
      'auth.code': { ...integer, secret: true, requiredWhen: { 'flag.live': true } },
      'auth.cycle': { ...text, secret: true, requiredWhen: { 'flag.live': true } },
      'auth.other': text,
      'auth.second': { ...text, secret: true, requiredWhen: { 'auth.key': 'real' } },
      'auth.url': text,
    },
    default: {
      flag: { raw: false, live: '${flag.raw}' },
      auth: { key: 'dev', keys: ['dev-old'], code: 'not-a-number', cycle: '${auth.other}', other: '${auth.cycle}', second: 'dev2', url: 'https://${auth.cycle??guest}' },
    },
  };
  // When flag.live resolves to true via a reference + env, every file entry of those secrets is dropped (no wrong type or circle, and fallback is not used).
  assert.deepEqual(problems(() => load(files, { FLAG_RAW: 'true', AUTH_KEYS_ADD: 'real-old', AUTH_CODE: '7', AUTH_KEY: 'real' })), [
    'auth.cycle: missing',
    'auth.second: missing',
  ]);
  const live = load(files, { FLAG_RAW: 'true', AUTH_KEY: 'real', AUTH_KEYS_ADD: 'real-old', AUTH_CODE: '7', AUTH_CYCLE: 'ok', AUTH_SECOND: 'real2' });
  assert.deepEqual(live.get('auth.keys'), ['real-old']);
  assert.equal(live.get('auth.other'), 'ok');

  // With _REMOVE alone and no earlier env list, auth.keys is missing when required, [] when not.
  const simple = {
    settings: { 'flag.live': boolean, 'auth.keys': { ...list, secret: true, requiredWhen: { 'flag.live': true } } },
    default: { flag: { live: true }, auth: { keys: ['dev'] } },
  };
  assert.deepEqual(problems(() => load(simple, { AUTH_KEYS_REMOVE: 'dev' })), ['auth.keys: missing']);
  assert.deepEqual(load(simple, { FLAG_LIVE: 'false', AUTH_KEYS_REMOVE: 'dev' }).get('auth.keys'), []);
  assert.deepEqual(load(simple, { FLAG_LIVE: 'false', AUTH_KEYS_ADD: 'mine' }).get('auth.keys'), ['dev', 'mine']);

  // When flag.live is false, the file entries count again, so wrong type and circle are reported.
  assert.deepEqual(problems(() => load(files, { FLAG_RAW: 'false' })), ['auth.code: wrong type', 'auth.cycle: circle', 'auth.other: circle']);

  // When the condition target itself fails, a secret still relying on files is suppressed.
  assert.deepEqual(problems(() => load(simple, { FLAG_LIVE: 'nope' })), ['flag.live: wrong type']);

  // Once a plain env var (or null) removes a secret's file entries and it has a value, requiredWhen no longer blocks it.
  const envReplaced = {
    settings: {
      'flag.live': boolean,
      'auth.key': { ...text, secret: true, requiredWhen: { 'flag.live': true } },
      'auth.keys': { ...list, secret: true, requiredWhen: { 'flag.live': true } },
      'auth.after': { ...text, requiredWhen: { 'auth.key': 'real', 'auth.keys': ['real-list'] } },
    },
    default: { flag: { live: true }, auth: { key: 'dev', keys: ['dev-list'] } },
    production: { auth: { keys: null } },
  };
  assert.deepEqual(
    problems(() => load(envReplaced, { ...PRODUCTION, FLAG_LIVE: 'nope', AUTH_KEY: 'real', AUTH_KEYS_ADD: 'real-list' })),
    ['auth.after: missing', 'flag.live: wrong type'],
  );

  // Short-circuiting requiredWhen on a secret: a mismatching sibling lets file entries count (and avoids a cycle).
  const shortCircuit = {
    settings: {
      'a.mode': text,
      'a.bad': boolean,
      'a.key': { ...text, secret: true, requiredWhen: { 'a.bad': true, 'a.mode': 'live' } },
      'a.loop': { ...text, secret: true, requiredWhen: { 'a.back': 'dev', 'a.mode': 'live' } },
      'a.back': text,
    },
    default: { a: { mode: 'test', key: 123, loop: 'dev', back: '${a.loop}' } },
  };
  assert.deepEqual(problems(() => load(shortCircuit, { A_BAD: 'nope' })), ['a.bad: wrong type', 'a.key: wrong type']);
  assert.deepEqual(problems(() => load(shortCircuit, { A_BAD: 'false', A_MODE: 'live', A_KEY: 'ok' })), ['a.back: circle', 'a.loop: circle']);
});

test('a reference fallback runs only when a setting has no value', () => {
  const loaded = load(
    {
      settings: {
        'v.empty': text,
        'v.zero': integer,
        'v.off': boolean,
        'v.emptyList': list,
        'v.unset': text,
        'v.cleared': text,
        'v.items': list,
        'v.port': integer,
        'r.fromEmpty': text,
        'r.fromEmptyInline': text,
        'r.fromZero': text,
        'r.fromOff': text,
        'r.fromEmptyList': list,
        'r.fromUnset': text,
        'r.fromCleared': text,
        'r.emptyFallback': text,
        'r.wholePort': integer,
        'r.wholeList': list,
        'r.fromEnv': text,
        'r.escaped': text,
      },
      default: {
        v: { empty: '', zero: 0, off: false, emptyList: [], cleared: 'before', items: ['a'], port: 443 },
        r: {
          fromEmpty: '${v.empty??fallback}',
          fromEmptyInline: 'x-${v.empty??fallback}',
          fromZero: 'n=${v.zero??9}',
          fromOff: 'b=${v.off??true}',
          fromEmptyList: '${v.emptyList??fallback}',
          fromUnset: '${v.unset??http://localhost:8080/a??b}',
          fromCleared: '${v.cleared??after}',
          emptyFallback: '${v.unset??}',
          wholePort: '${v.port??80}',
          wholeList: '${v.items??x}',
          escaped: '$${v.unset??fallback}',
        },
      },
      production: { v: { cleared: null }, r: { 'wholeList+': ['b'] } },
    },
    { ...PRODUCTION, V_UNSET: '', R_FROM_ENV: '${v.unset??fallback}' },
  );
  assert.equal(loaded.get('r.fromEmpty'), '');
  assert.equal(loaded.get('r.fromEmptyInline'), 'x-');
  assert.equal(loaded.get('r.fromZero'), 'n=0');
  assert.equal(loaded.get('r.fromOff'), 'b=false');
  assert.deepEqual(loaded.get('r.fromEmptyList'), []);
  assert.equal(loaded.get('r.fromUnset'), 'http://localhost:8080/a??b');
  assert.equal(loaded.get('r.fromCleared'), 'after');
  assert.equal(loaded.get('r.emptyFallback'), '');
  assert.equal(loaded.get('r.wholePort'), 443);
  assert.deepEqual(loaded.get('r.wholeList'), ['a', 'b']);
  assert.equal(loaded.get('r.fromEnv'), '${v.unset??fallback}');
  assert.equal(loaded.get('r.escaped'), '${v.unset??fallback}');

  // Whole-value fallback is always text; unknown, failed, missing, circled, or list-in-text targets do not use the fallback.
  assert.deepEqual(
    problems(() =>
      load(
        {
          settings: {
            'v.unset': text,
            'v.list': list,
            'v.req': { ...text, requiredIn: ['production'] },
            'v.bad': integer,
            'v.a': text,
            'v.b': text,
            'r.intFallback': integer,
            'r.listFallback': list,
            'r.listFallbackAdd': list,
            'r.unknown': text,
            'r.listInText': text,
            'r.fromReq': text,
            'r.fromBad': text,
            'r.fromCycle': text,
            'r.mixed': text,
          },
          default: {
            v: { list: [], a: '${v.b??x}', b: '${v.a??y}' },
            r: {
              intFallback: '${v.unset??80}',
              listFallback: '${v.unset??x}',
              listFallbackAdd: '${v.unset??x}',
              unknown: '${no.such??ok}',
              listInText: 'x-${v.list??ok}',
              fromReq: '${v.req??ok}',
              fromBad: '${v.bad??ok}',
              fromCycle: '${v.a??ok}',
              mixed: '${v.unset} ${v.unset??ok}',
            },
          },
          production: { r: { 'listFallbackAdd+': ['a'] } },
        },
        { ...PRODUCTION, V_BAD: 'nope' },
      ),
    ),
    [
      'r.intFallback: wrong type',
      'r.listFallback: wrong type',
      'r.listFallbackAdd: wrong type',
      'r.listInText: bad reference',
      'r.mixed: bad reference',
      'r.unknown: bad reference',
      'v.a: circle',
      'v.b: circle',
      'v.bad: wrong type',
      'v.req: missing',
    ],
  );
});

test('an environment file can extend another file', () => {
  const settings = {
    'http.port': integer,
    'http.origins': list,
    'mail.host': text,
    'mail.from': text,
    'auth.key': { ...text, secret: true, requiredIn: ['production'] },
  };
  // default.json is loaded once even when the chain mentions "default", so "+" entries are not doubled.
  const loaded = load(
    {
      settings,
      default: { http: { port: 80, 'origins+': ['a', 'b', 'k'] }, mail: { host: 'smtp.dev', from: 'dev@example.com' } },
      shared: { extends: 'default', http: { port: 443, 'origins-': ['a'] }, mail: null, auth: { key: 'from-shared' } },
      production: { extends: 'shared', http: { 'origins+': ['a', 'c'] }, mail: { from: 'prod@example.com' } },
    },
    { ...PRODUCTION, AUTH_KEY: 'real', HTTP_ORIGINS_REMOVE: 'b' },
  );
  assert.equal(loaded.get('http.port'), 443);
  assert.deepEqual(loaded.get('http.origins'), ['k', 'a', 'c']);
  assert.equal(loaded.get('mail.host'), undefined);
  assert.equal(loaded.get('mail.from'), 'prod@example.com');
  assert.equal(loaded.get('auth.key'), 'real');

  // Secrets from an extended file do not count where required, and nested "extends" plus unknown keys are reported.
  assert.deepEqual(
    problems(() =>
      load({
        settings,
        default: {},
        shared: { auth: { key: 'from-shared' }, http: { old: 1 } },
        production: { extends: 'shared', http: { extends: 'nope' } },
      }),
    ),
    ['auth.key: missing', 'http.extends: unknown', 'http.old: unknown'],
  );

  // Missing file, invalid value, or circle in extends stops with the single extends problem.
  for (const bad of ['missing', '', null as unknown as string, 123 as unknown as string]) {
    assert.deepEqual(
      problems(() => load({ settings, default: {}, production: { extends: bad, http: { old: 1 } } })),
      ['extends: bad reference'],
      String(bad),
    );
  }
  assert.deepEqual(
    problems(() => load({ settings, default: {}, production: { extends: 'production' } })),
    ['extends: circle'],
  );
  assert.deepEqual(
    problems(() => load({ settings, default: {}, a: { extends: 'b' }, b: { extends: 'a' }, production: { extends: 'a', http: { old: 1 } } })),
    ['extends: circle'],
  );
});

test('a fallback is evaluated only when used and can be nested', () => {
  // Unused fallbacks are never checked for unknown names, list-in-text, or self/mutual circles.
  const loaded = load({
    settings: {
      'a.set': text,
      'a.unset': text,
      'a.unset2': text,
      'a.port': integer,
      'a.list': list,
      'r.skipBad': text,
      'r.skipSelf': text,
      'r.skipList': text,
      'r.nestedInt': integer,
      'r.nestedList': list,
      'r.nestedText': text,
      'r.escapedInFallback': text,
    },
    default: {
      a: { set: 'ok', port: 5432, list: ['p'] },
      r: {
        skipBad: '${a.set??${no.such}}',
        skipSelf: '${a.set??${r.skipSelf}}',
        skipList: 'v=${a.set??${a.list}}',
        nestedInt: '${a.unset??${a.unset2??${a.port}}}',
        nestedList: '${a.unset??${a.list}}',
        nestedText: 'p=${a.unset??${a.port??80}}',
        escapedInFallback: '${a.unset??$${open}',
      },
    },
    production: { r: { 'nestedList+': ['q'] } },
  });
  assert.equal(loaded.get('r.skipBad'), 'ok');
  assert.equal(loaded.get('r.skipSelf'), 'ok');
  assert.equal(loaded.get('r.skipList'), 'v=ok');
  assert.equal(loaded.get('r.nestedInt'), 5432);
  assert.deepEqual(loaded.get('r.nestedList'), ['p', 'q']);
  assert.equal(loaded.get('r.nestedText'), 'p=5432');
  assert.equal(loaded.get('r.escapedInFallback'), '${open');

  // Mutual fallback circle is harmless when one side is set, and reports only the active circle when both are unset.
  const mutual = {
    settings: { 'u.a': text, 'u.b': text, 'r.x': text, 'r.y': text, 'r.lead': text },
    default: { r: { x: '${u.a??${r.y}}', y: '${u.b??${r.x}}', lead: '${r.x??z}' } },
  };
  assert.equal(load(mutual, { U_A: 'winner' }).get('r.y'), 'winner');
  assert.deepEqual(problems(() => load(mutual, {})), ['r.x: circle', 'r.y: circle']);

  // When a target is already in a circle, a fallback that points back into it is NOT entered, so outer settings stay out of the circle.
  assert.deepEqual(
    problems(() =>
      load({
        settings: { 'a.b': text, 'a.d': text, 'a.a': text, 'a.c': text, 'u.x': text, 'r.badInt': integer },
        default: { a: { b: '${a.d}', d: '${a.b}', a: '${a.b??${a.c}}', c: '${a.a}' }, r: { badInt: '${u.x??${u.x??80}}' } },
      }),
    ),
    ['a.b: circle', 'a.d: circle', 'r.badInt: wrong type'],
  );
});

test('an environment file can extend a list of files once each', () => {
  const settings = {
    'flag.strict': boolean,
    'auth.key': { ...text, secret: true, requiredWhen: { 'flag.strict': true } },
    'http.origins': list,
    'http.order': list,
  };
  // Diamond: production -> [b, c], b -> x, c -> [y, x]. Expected order: default, x, b, y, c, production.
  // If x ran twice or after b, flag.strict would flip back to true (dropping auth.key) and order would change.
  const loaded = load({
    settings,
    default: { 'http': { 'order+': ['default'], 'origins+': ['root'] } },
    x: { flag: { strict: true }, auth: { key: 'dev' }, http: { 'order+': ['x'], 'origins+': ['shared'] } },
    b: { extends: 'x', flag: { strict: false }, http: { 'order+': ['b'], 'origins-': ['shared'] } },
    y: { extends: ['default'], http: { 'order+': ['y'] } },
    c: { extends: ['y', 'x'], http: { 'order+': ['c'], 'origins+': ['eu'] } },
    production: { extends: ['b', 'c', 'default'], http: { 'order+': ['prod'] } },
  });
  assert.deepEqual(loaded.get('http.order'), ['default', 'x', 'b', 'y', 'c', 'prod']);
  assert.deepEqual(loaded.get('http.origins'), ['root', 'eu']);
  assert.equal(loaded.get('auth.key'), 'dev');

  // Empty list or invalid entry is bad reference; if both a missing entry and a circle exist, circle wins.
  for (const bad of [[], ['b', ''], [123]]) {
    assert.deepEqual(
      problems(() => load({ settings, default: {}, b: {}, production: { extends: bad } })),
      ['extends: bad reference'],
      JSON.stringify(bad),
    );
  }
  assert.deepEqual(
    problems(() => load({ settings, default: {}, c: { extends: 'production' }, production: { extends: ['missing', 'c'] } })),
    ['extends: circle'],
  );
  assert.deepEqual(
    problems(() => load({ settings, default: {}, c: { extends: 'production' }, production: { extends: ['', 'c'] } })),
    ['extends: circle'],
  );
});

test('a reference name can itself be built from references', () => {
  const settings = {
    'region': text,
    'endpoints.eu1': text,
    'endpoints.eu2': text,
    'endpoints.eu3': text,
    'endpoints.fallback': text,
    'lists.eu1': list,
    'lists.eu2': list,
    'lists.eu3': list,
    'api.url': text,
    'api.hosts': list,
    'flag.live': boolean,
    'secrets.eu1': { ...text, secret: true, requiredWhen: { 'flag.live': true } },
    'secrets.eu2': { ...text, secret: true },
    'secrets.eu3': { ...text, secret: true },
    'api.secretRef': text,
  };
  const files = {
    settings,
    default: {
      endpoints: { eu1: 'https://eu1.internal', eu2: 'https://eu2.internal', fallback: 'https://fallback.internal' },
      lists: { eu1: ['a'], eu2: ['b'], eu3: ['c'] },
      secrets: { eu1: 'dev-secret' },
      api: {
        url: '${endpoints.${region??eu1}??${endpoints.fallback}}',
        hosts: '${lists.${region??eu1}}',
        secretRef: '${secrets.${region??eu1}??guest}',
      },
    },
    production: { api: { 'hosts+': ['extra'] } },
  };
  // Default region (unset -> eu1), overridden region (eu2), and known-but-unset region (eu3 -> nested fallback).
  assert.equal(load(files).get('api.url'), 'https://eu1.internal');
  assert.deepEqual(load(files, { ...PRODUCTION, REGION: 'eu2' }).get('api.hosts'), ['b', 'extra']);
  assert.equal(load(files, { ...PRODUCTION, REGION: 'eu3' }).get('api.url'), 'https://fallback.internal');
  // Unknown resolved name is bad reference (fallback not used), and ?? inside an env var stays part of the name.
  assert.deepEqual(problems(() => load(files, { ...PRODUCTION, REGION: 'eu4' })), ['api.hosts: bad reference', 'api.secretRef: bad reference', 'api.url: bad reference']);
  assert.deepEqual(
    problems(() =>
      load(
        {
          settings: { region: text, 'endpoints.eu1': text, 'api.url': text },
          default: { endpoints: { eu1: 'ok' }, api: { url: '${endpoints.${region}}' } },
        },
        { REGION: 'eu1??fake' },
      ),
    ),
    ['api.url: bad reference'],
  );
  // Dynamic target referencing a secret required by requiredWhen suppresses outer setting even with a fallback.
  assert.deepEqual(problems(() => load(files, { ...PRODUCTION, FLAG_LIVE: 'true' })), ['secrets.eu1: missing']);

  // Failing name resolution (unset, list, or failing target) never falls back to the outer fallback.
  assert.deepEqual(
    problems(() =>
      load(
        {
          settings: { 'u.r': text, 'u.list': list, 'u.bad': integer, 'a.x': text, 'a.y': text, 'a.z': text },
          default: { u: { list: ['eu1'] }, a: { x: '${e.${u.r}??ok}', y: '${e.${u.list}??ok}', z: '${e.${u.bad}??ok}' } },
        },
        { U_BAD: 'nope' },
      ),
    ),
    ['a.x: bad reference', 'a.y: bad reference', 'u.bad: wrong type'],
  );

  // Dynamic circles depend on the resolved target, and catch both branches when two dynamic references circle back.
  const dyn = {
    settings: { region: text, 'r.a': text, 'r.b': text, 'e.eu1': text, 'e.eu2': text, 'api.url': text, 'api.both': text },
    default: { e: { eu1: '${api.url}', eu2: 'ok' }, api: { url: '${e.${region}}', both: '${e.${r.a}} ${e.${r.b}}' } },
  };
  assert.deepEqual(problems(() => load(dyn, { REGION: 'eu1', R_A: 'eu2', R_B: 'eu2' })), ['api.url: circle', 'e.eu1: circle']);
  assert.equal(load(dyn, { REGION: 'eu2', R_A: 'eu2', R_B: 'eu2' }).get('e.eu1'), 'ok');
  assert.deepEqual(
    problems(() =>
      load({
        settings: { 'r.a': text, 'r.b': text, 'e.eu1': text, 'e.eu2': text, 'api.both': text },
        default: { r: { a: 'eu1', b: 'eu2' }, e: { eu1: '${api.both}', eu2: '${api.both}' }, api: { both: '${e.${r.a}} ${e.${r.b}}' } },
      }),
    ),
    ['api.both: circle', 'e.eu1: circle', 'e.eu2: circle'],
  );

  // Dynamic name referencing a secret hides the result even when the outer fallback is used.
  const dynSecret = load(
    {
      settings: { region: { ...text, secret: true }, 'e.eu1': text, 'api.url': text },
      default: { api: { url: '${e.${region}??fallback}' } },
    },
    { REGION: 'eu1' },
  );
  assert.equal(dynSecret.get('api.url'), 'fallback');
  assert.ok(lines(dynSecret).includes('api.url = ***'));
});
