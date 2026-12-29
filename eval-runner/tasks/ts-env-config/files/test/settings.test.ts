import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseEnv } from 'node:util';
import { allowOrigin, loadSettings, readWorkerSettings, workerEnv } from '../src/index.ts';

const root = path.join(import.meta.dirname, '..');

const schema = {
  environments: ['development', 'staging', 'production'],
  settings: {
    'http.port': { type: 'integer', variable: 'PORT' },
    'http.publicUrl': { type: 'text' },
    'http.allowedOrigins': { type: 'list' },
  },
};
const defaults = {
  http: { port: 8080, publicUrl: 'http://localhost:${http.port}', allowedOrigins: ['https://status.example.com'] },
};

function load(files: Record<string, unknown>, env: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-'));
  for (const [name, content] of Object.entries({ schema, default: defaults, ...files })) {
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(content));
  }
  return loadSettings({ dir, env });
}

test('the file of the environment wins over default.json', () => {
  const files = { production: { http: { port: 80 } } };
  assert.equal(load(files, { APP_ENV: 'production' }).get('http.port'), 80);
  assert.equal(load(files, { APP_ENV: 'development' }).get('http.port'), 8080);
});

test('a variable wins over default.json', () => {
  assert.equal(load({}, { PORT: '81' }).get('http.port'), 81);
});

test('a reference is filled in', () => {
  assert.equal(load({}, {}).get('http.publicUrl'), 'http://localhost:8080');
});

test('listed pages and our own may call us', () => {
  const settings = load({}, {});
  assert.equal(allowOrigin(settings, 'https://status.example.com'), 'https://status.example.com');
  assert.equal(allowOrigin(settings, 'http://localhost:8080'), 'http://localhost:8080');
  assert.equal(allowOrigin(settings, 'https://other.example.com'), null);
});

test('the export worker reads the settings', () => {
  const settings = readWorkerSettings(workerEnv(load({}, { PORT: '81' })));
  assert.equal(settings.get('http.port'), 81);
});

test('every environment loads', () => {
  const dir = path.join(root, 'config');
  const secrets = { DATABASE_PASSWORD: 'a', MAIL_PASSWORD: 'b', ALERTS_TOKEN: 'c', SESSION_KEY: 'd' };
  assert.equal(loadSettings({ dir, env: {} }).environment, 'development');
  for (const environment of ['staging', 'production']) {
    const deployed = parseEnv(fs.readFileSync(path.join(root, 'deploy', `${environment}.env`), 'utf8'));
    assert.equal(loadSettings({ dir, env: { ...deployed, ...secrets } }).environment, environment);
  }
});
