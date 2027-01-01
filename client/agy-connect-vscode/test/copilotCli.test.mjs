import './own_home.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { afterEach, beforeEach, describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { applyGatewayConfig, isManagedByExtension, revertGatewayConfig } = require('../src/configBackup.js');
const {
  addToCopilotCli,
  deriveCopilotCliKey,
  getCopilotCliCommand,
  isInCopilotCli,
  removeFromCopilotCli,
} = require('../src/copilotCli.js');
const { generateDeviceKeypair } = require('../src/dpopCrypto.js');
const { createLoopbackProxy } = require('../src/loopbackProxy.js');
const { renderUsageWebviewHtml } = require('../src/usageWebview.js');

const onWindows = process.platform === 'win32';
const SECRET = '0123456789abcdef';
const KEY = 'a260ae63e65e56845a5ed9777ae0883792651c91cc0013b4d13333c158f3c260';
const MODELS = [
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', maxInputTokens: 983040, maxOutputTokens: 65536, supportsImages: true, supportsTools: true, effortLevels: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'plain', name: 'Plain', maxInputTokens: 119808, maxOutputTokens: 8192, supportsImages: false, supportsTools: true, effortLevels: [] },
  { id: 'no-tools', name: 'No tools', maxInputTokens: 1000, maxOutputTokens: 100, supportsImages: false, supportsTools: false, effortLevels: [] },
];

let homeDir;
let files;
let savedCopilotEnv;
beforeEach(() => {
  savedCopilotEnv = {
    COPILOT_HOME: process.env.COPILOT_HOME,
    COPILOT_PROVIDERS_CONFIG: process.env.COPILOT_PROVIDERS_CONFIG,
  };
  delete process.env.COPILOT_HOME;
  delete process.env.COPILOT_PROVIDERS_CONFIG;
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy cli's home "));
  const own = path.join(homeDir, '.config', 'antigravity');
  files = {
    key: path.join(own, 'copilot-cli.key'),
    state: path.join(own, 'copilot-cli.json'),
    folder: path.join(homeDir, '.copilot'),
    providers: path.join(homeDir, '.copilot', 'providers.json'),
  };
});
afterEach(() => {
  for (const [key, value] of Object.entries(savedCopilotEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(homeDir, { recursive: true, force: true });
});

const add = (changes = {}) =>
  addToCopilotCli({ homeDir, env: {}, port: 8787, localSecret: SECRET, models: MODELS, ...changes });
const read = (file = files.providers) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (content, file = files.providers) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const modeOf = (file) => fs.statSync(file).mode & 0o777;

describe('models in the Copilot CLI', () => {
  it('writes a provider without a key in it, and the limits and abilities of every model', () => {
    assert.equal(add(), 'ready');
    const { providers, models } = read();
    assert.equal(providers.length, 1);
    const { apiKeyCommand, ...provider } = providers[0];
    assert.deepEqual(provider, {
      name: 'company-gateway',
      type: 'openai',
      baseUrl: 'http://127.0.0.1:8787/v1',
      headers: { 'X-AGY-Client-Surface': 'copilot-cli' },
    });
    assert.deepEqual(models, [
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        provider: 'company-gateway',
        maxPromptTokens: 983040,
        maxContextWindowTokens: 1048576,
        capabilities: { supports: { vision: true, toolCalls: true, reasoning_effort: ['low', 'medium', 'high', 'xhigh'] } },
      },
      {
        id: 'plain',
        name: 'Plain',
        provider: 'company-gateway',
        maxPromptTokens: 119808,
        maxContextWindowTokens: 128000,
        capabilities: { supports: { vision: false, toolCalls: true } },
      },
    ]);
    const shown = onWindows
      ? execFileSync('cmd.exe', ['/d', '/s', '/c', `"${apiKeyCommand}"`], { windowsVerbatimArguments: true })
      : execFileSync('sh', ['-c', apiKeyCommand]);
    assert.equal(
      shown.toString().trim(),
      `${KEY}.${Buffer.from(process.cwd(), 'utf8').toString('base64url')}`,
    );
    assert.equal(deriveCopilotCliKey(SECRET), KEY);
    const everything = [files.key, files.state, files.providers].map((file) => fs.readFileSync(file, 'utf8')).join();
    assert.ok(!everything.includes(SECRET));
  });

  it('quotes the path for the shell that runs the command', () => {
    add({ platform: 'linux' });
    assert.match(
      read().providers[0].apiKeyCommand,
      /^sh -c 'printf "%s\.%s\\n" "\$\(cat "\$1"\)" "\$\(printf "%s" "\$\(pwd\)" \| base64 \| tr "\+\/" "-_" \| tr -d "=\\n"\)"' _ '.*agy cli'\\''s home .*copilot-cli\.key'$/,
    );
    add({ platform: 'win32' });
    assert.match(
      read().providers[0].apiKeyCommand,
      /^powershell -NoProfile -NonInteractive -Command "\$k=\(Get-Content -LiteralPath '.*agy cli''s home .*copilot-cli\.key' -Raw\)\.Trim\(\); \$b=\[Convert\]::ToBase64String\(\[Text\.Encoding\]::UTF8\.GetBytes\(\(Get-Location\)\.Path\)\)\.TrimEnd\('='\)\.Replace\('\+','-'\)\.Replace\('\/','_'\); Write-Output \(\$k\+'\.'\+\$b\)"$/,
    );
  });

  it('changes nothing on disk when nothing changed', () => {
    add();
    const old = new Date('2026-01-01T00:00:00Z');
    for (const file of [files.key, files.state, files.providers]) fs.utimesSync(file, old, old);
    assert.equal(add(), 'ready');
    for (const file of [files.key, files.state, files.providers]) assert.equal(fs.statSync(file).mtimeMs, old.getTime(), file);
  });

  it('follows a new port, a new sign-in and the models an admin allows', () => {
    add();
    add({ port: 9000, localSecret: 'another', models: MODELS.slice(1) });
    assert.equal(read().providers.length, 1);
    assert.equal(read().providers[0].baseUrl, 'http://127.0.0.1:9000/v1');
    assert.deepEqual(read().models.map((model) => model.id), ['plain']);
    assert.equal(fs.readFileSync(files.key, 'utf8').trim(), deriveCopilotCliKey('another'));
    assert.equal(add({ models: [] }), 'none');
    assert.ok(!fs.existsSync(files.folder) && !fs.existsSync(files.key) && !isInCopilotCli({ homeDir }));
  });

  it("keeps the user's own entries and gives the file back exactly as it was", () => {
    const original = '{ "note": 1,\n\t"models": [{"id":"qwen3","provider":"local"}], "providers": [ {"name":"local","baseUrl":"http://127.0.0.1:11434/v1","apiKey":"own"} ] }';
    write(original);
    add();
    assert.equal(read().note, 1);
    assert.deepEqual(read().providers.map((provider) => provider.name), ['local', 'company-gateway']);
    assert.deepEqual(read().models.map((model) => model.id), ['qwen3', 'gemini-4-neon', 'plain']);
    assert.ok(isInCopilotCli({ homeDir }));
    removeFromCopilotCli({ homeDir });
    assert.equal(fs.readFileSync(files.providers, 'utf8'), original);
    assert.ok(!fs.existsSync(files.key) && !fs.existsSync(files.state));
    removeFromCopilotCli({ homeDir });
    assert.equal(fs.readFileSync(files.providers, 'utf8'), original);
  });

  it('keeps what the user added in the meantime', () => {
    add();
    const changed = read();
    changed.providers.push({ name: 'local', baseUrl: 'http://127.0.0.1:11434/v1' });
    write(JSON.stringify(changed));
    add({ port: 9000 });
    removeFromCopilotCli({ homeDir });
    assert.deepEqual(read(), { providers: [{ name: 'local', baseUrl: 'http://127.0.0.1:11434/v1' }], models: [] });
  });

  it('deletes its folder only when nothing else is in it', () => {
    add();
    write('{}', path.join(files.folder, 'settings.json'));
    removeFromCopilotCli({ homeDir });
    assert.deepEqual(fs.readdirSync(files.folder), ['settings.json']);
  });

  it('starts from an empty file and from empty lists', () => {
    for (const original of ['', '  \n', '{"providers":null,"models":null}']) {
      write(original);
      assert.equal(add(), 'ready');
      assert.equal(read().models.length, 2);
      removeFromCopilotCli({ homeDir });
      assert.equal(fs.readFileSync(files.providers, 'utf8'), original);
    }
  });

  it('never touches a file it does not understand, or a provider that is not ours', () => {
    const cases = {
      '{ "providers": [ // mine': 'unreadable',
      '[]': 'unreadable',
      '{"providers":{"name":"x"}}': 'unreadable',
      '{"providers":[{"name":"company-gateway","baseUrl":"https://other.example"}]}': 'name_taken',
    };
    for (const [content, expected] of Object.entries(cases)) {
      write(content);
      assert.equal(add(), expected);
      removeFromCopilotCli({ homeDir });
      assert.equal(fs.readFileSync(files.providers, 'utf8'), content);
      assert.ok(!fs.existsSync(files.state));
    }
  });

  it('leaves a file alone that broke in the meantime', () => {
    add();
    write('{ broken');
    removeFromCopilotCli({ homeDir });
    assert.equal(fs.readFileSync(files.providers, 'utf8'), '{ broken');
    assert.ok(!fs.existsSync(files.key));
  });

  it('uses the place that Copilot was told to use, and finds it again later', () => {
    const elsewhere = path.join(homeDir, 'dotfiles');
    fs.mkdirSync(files.folder, { recursive: true });
    add({ env: { COPILOT_HOME: elsewhere } });
    assert.equal(read(path.join(elsewhere, 'providers.json')).models.length, 2);
    removeFromCopilotCli({ homeDir });
    assert.deepEqual(fs.readdirSync(elsewhere), [], 'the folder is not ours to delete');
    assert.ok(fs.existsSync(files.folder), 'an empty default folder stays when another folder was used');

    const file = path.join(homeDir, 'my-models.json');
    add({ env: { COPILOT_HOME: elsewhere, COPILOT_PROVIDERS_CONFIG: file } });
    assert.equal(read(file).models.length, 2);
    add({ env: {}, port: 9000 });
    assert.equal(read(file).providers[0].baseUrl, 'http://127.0.0.1:9000/v1');
    removeFromCopilotCli({ homeDir });
    assert.ok(!fs.existsSync(file));

    add({ env: { COPILOT_HOME: 'here', COPILOT_PROVIDERS_CONFIG: 'there.json' } });
    assert.equal(read().models.length, 2);
  });

  it('keeps links and file permissions', { skip: onWindows }, () => {
    const real = path.join(homeDir, 'dotfiles', 'providers.json');
    write('{"providers":[]}', real);
    fs.chmodSync(real, 0o640);
    fs.mkdirSync(files.folder);
    fs.symlinkSync(real, files.providers);
    add();
    assert.ok(fs.lstatSync(files.providers).isSymbolicLink());
    assert.equal(read(real).models.length, 2);
    assert.equal(modeOf(real), 0o640);
    assert.equal(modeOf(files.key), 0o600);
    assert.equal(modeOf(files.state), 0o600);
    removeFromCopilotCli({ homeDir });
    assert.ok(fs.lstatSync(files.providers).isSymbolicLink());
    assert.equal(fs.readFileSync(real, 'utf8'), '{"providers":[]}');
  });

  it('keeps a dangling symlink when creating and removing providers.json', { skip: onWindows }, () => {
    const target = path.join(homeDir, 'dotfiles', 'providers.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.mkdirSync(files.folder, { recursive: true });
    fs.symlinkSync(path.join('..', 'dotfiles', 'providers.json'), files.providers);
    assert.equal(add(), 'ready');
    assert.ok(fs.lstatSync(files.providers).isSymbolicLink());
    assert.equal(read(target).models.length, 2);
    removeFromCopilotCli({ homeDir });
    assert.ok(fs.lstatSync(files.providers).isSymbolicLink());
    assert.ok(!fs.existsSync(target));
  });

  it('keeps models when the user replaces company-gateway with their own provider', () => {
    add();
    const replaced = fs.readFileSync(files.providers, 'utf8').replace('"copilot-cli"', '"my-tool"');
    write(replaced);
    removeFromCopilotCli({ homeDir });
    assert.equal(fs.readFileSync(files.providers, 'utf8'), replaced);
    assert.ok(!fs.existsSync(files.key) && !fs.existsSync(files.state));
  });

  it('recreates a deleted state file even when providers.json is unchanged', () => {
    add();
    fs.rmSync(files.state);
    assert.equal(add(), 'ready');
    assert.ok(fs.existsSync(files.state));
    removeFromCopilotCli({ homeDir });
    assert.ok(!fs.existsSync(files.providers));

    const other = '{\n  "providers": [\n    {\n      "name": "local"\n    }\n  ],\n  "models": []\n}\n';
    write(other);
    add();
    fs.rmSync(files.state);
    assert.equal(add(), 'ready');
    assert.ok(fs.existsSync(files.state));
    removeFromCopilotCli({ homeDir });
    assert.equal(fs.readFileSync(files.providers, 'utf8'), other);

    // An orphaned model from our provider is also treated as ours when the state file is missing.
    write('{"providers":[],"models":[{"id":"stale","provider":"company-gateway"}]}');
    assert.equal(add(), 'ready');
    removeFromCopilotCli({ homeDir });
    assert.ok(!fs.existsSync(files.providers));
  });

  it('ignores a state file with a relative path or non-string original', () => {
    write('{"providersPath":"relative/providers.json","original":null}', files.state);
    assert.equal(add(), 'ready');
    assert.equal(read().models.length, 2);
    write(JSON.stringify({ providersPath: files.providers, original: 42 }), files.state);
    assert.equal(add(), 'ready');
    removeFromCopilotCli({ homeDir });
    assert.ok(!fs.existsSync(files.providers));
  });

  it('goes away together with the gateway settings', () => {
    applyGatewayConfig({ homeDir, port: 8787, localSecret: SECRET, allowedModels: [] });
    add();
    revertGatewayConfig({ homeDir });
    assert.ok(!fs.existsSync(files.folder) && !fs.existsSync(files.key) && !fs.existsSync(files.state));
  });

  it('still clears the gateway manifest when Copilot CLI cleanup hits a directory', () => {
    applyGatewayConfig({ homeDir, port: 8787, localSecret: SECRET, allowedModels: [] });
    add();
    fs.rmSync(files.providers);
    fs.mkdirSync(files.providers);
    const result = revertGatewayConfig({ homeDir });
    assert.equal(isManagedByExtension({ homeDir }), false);
    assert.ok(result.copilotCliWarning, 'expected a warning when providers.json is a directory');
  });

  it('starts the CLI with a model, unless the user has chosen one of ours', () => {
    const command = () => getCopilotCliCommand({ homeDir, env: {}, models: MODELS });
    assert.equal(command(), 'copilot --model company-gateway/gemini-4-neon');
    write('{"model":"gpt-6"}', path.join(files.folder, 'settings.json'));
    assert.equal(command(), 'copilot --model company-gateway/gemini-4-neon');
    write('{"model":"company-gateway/plain"}', path.join(files.folder, 'settings.json'));
    assert.equal(command(), 'copilot');
    const evil = [{ ...MODELS[0], id: 'x; rm -rf ~' }];
    assert.equal(getCopilotCliCommand({ homeDir, env: { COPILOT_HOME: '/nowhere' }, models: evil }), 'copilot');
  });
});

describe('the Copilot CLI at the local proxy', () => {
  const opened = [];
  afterEach(async () => {
    for (const close of opened.splice(0)) await close();
  });

  /** Starts a fake gateway that answers with `answer` and the real proxy in front of it. */
  async function start(answer, proxyOptions = {}) {
    const seen = [];
    const gateway = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
        answer(res, req, seen.length);
      });
    });
    await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${gateway.address().port}`;
    const keys = generateDeviceKeypair();
    const alerts = [];
    const proxy = createLoopbackProxy({
      port: 0,
      localSecret: SECRET,
      deviceId: 'dev-1',
      privateJwk: keys.privateJwk,
      publicJwk: keys.publicJwk,
      brokerUrl: `${base}/api/v1/broker`,
      gatewayUrl: base,
      refreshToken: 'rt_1',
      accessToken: 'agy_bt_x.y.z',
      accessTokenExpiresAt: Date.now() + 600_000,
      onUpstreamAlert: (alert) => alerts.push(alert),
      ...proxyOptions,
    });
    const { port } = await proxy.start();
    opened.push(() => proxy.stop(), () => new Promise((resolve) => gateway.close(resolve)));
    const ask = async (pathName = '/v1/chat/completions', { method = 'POST', headers = {} } = {}) => {
      const response = await fetch(`http://127.0.0.1:${port}${pathName}`, {
        method,
        headers: { authorization: `Bearer ${KEY}`, ...headers },
        ...(method === 'POST' ? { body: '{"model":"gemini-4-neon"}' } : {}),
      });
      const text = await response.text();
      return { status: response.status, text, message: (() => { try { return JSON.parse(text).error.message; } catch { return null; } })() };
    };
    return { ask, seen, alerts, proxy, port };
  }
  const refuse = (status, message, headers = {}) => (res) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify({ error: { message } }));
  };

  it('passes a chat on under its own name, without its key', async () => {
    const { ask, seen } = await start((res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[]}\n\ndata: [DONE]\n\n');
    });
    const answer = await ask(undefined, { headers: { 'x-agy-client-surface': 'antigravity-ide', 'accept-encoding': 'zstd, gzip' } });
    assert.equal(answer.status, 200);
    assert.match(answer.text, /\[DONE\]/);
    assert.equal(seen[0].url, '/v1/chat/completions');
    assert.equal(seen[0].body, '{"model":"gemini-4-neon"}');
    assert.equal(seen[0].headers['x-agy-client-surface'], 'copilot-cli');
    assert.equal(seen[0].headers['accept-encoding'], undefined);
    assert.equal(seen[0].headers.authorization, 'Bearer agy_bt_x.y.z');
    assert.ok(!JSON.stringify(seen[0].headers).includes(KEY));
    assert.equal((await ask('/v1/models', { method: 'GET' })).status, 200);
  });

  it('does not let that key open anything else', async () => {
    const { ask, seen } = await start(refuse(200, 'reached'));
    const calls = [
      ['/v1beta/models/gemini-4-neon:generateContent', {}],
      ['/_agy_connect/usage', { method: 'GET' }],
      ['/_agy_connect/topup', {}],
      ['/v1/models', {}],
      ['/v1/chat/completions', { method: 'GET' }],
      ['/v1/chat/completions', { headers: { authorization: `Bearer ${SECRET}` } }],
      ['/v1/chat/completions', { headers: { authorization: '' } }],
      ['/v1/chat/completions', { headers: { 'x-agy-local-secret': 'wrong' } }],
      ['/v1/chat/completions', { headers: { 'x-agy-local-secret': '' } }],
      ['/v1/chat/completions', { headers: { 'x-agy-local-secret': '   ' } }],
      ['/v1/chat/completions', { headers: { origin: 'https://evil.example' } }],
    ];
    for (const [pathName, options] of calls) {
      assert.equal((await ask(pathName, options)).status, 403, `${pathName} ${JSON.stringify(options)}`);
    }
    assert.equal(seen.length, 0);
  });

  it('answers a refusal so that the CLI shows the reason at once', async () => {
    const budget = 'You have used your $25.00 budget for today. It resets on January 1 at 00:00 (UTC).';
    const cases = [
      [429, budget, { 'x-agy-block-category': 'budget' }, 402, `${budget} You can ask for more in the AI Enterprise Gateway panel.`],
      [403, 'COPILOT_DISABLED: x', {}, 400, 'Your admin has turned off GitHub Copilot for company models.'],
      [403, 'MODEL_DISABLED: x', { 'x-agy-block-category': 'model_policy' }, 400, 'You cannot use this model right now. Pick another model.'],
    ];
    for (const [status, message, headers, wantedStatus, wantedText] of cases) {
      const { ask, alerts } = await start(refuse(status, message, headers));
      const answer = await ask();
      assert.deepEqual([answer.status, answer.message], [wantedStatus, wantedText]);
      assert.equal(alerts[0].statusCode, status, 'the panel still sees the real status');
      assert.equal(alerts[0].clientSurface, 'copilot-cli');
    }
  });

  it('leaves a refusal that may pass, so that the CLI tries again', async () => {
    for (const [status, message] of [[429, 'Too many calls are running at once.'], [503, 'busy'], [401, 'expired']]) {
      const { ask } = await start(refuse(status, message, { 'retry-after': '3' }));
      const answer = await ask();
      assert.deepEqual([answer.status, answer.message], [status, message]);
    }
  });

  it('keeps X-AGY-Client-Surface even when Connection tries to strip it', async () => {
    const { port, seen } = await start(
      (res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      },
      { attributionProvider: () => ({ 'X-AGY-Client-Surface': 'vscode' }) },
    );
    const status = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/v1/chat/completions',
          headers: {
            authorization: `Bearer ${KEY}`,
            connection: 'x-agy-client-surface, accept-encoding',
            'accept-encoding': 'gzip',
            'content-type': 'application/json',
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(status, 200);
    assert.equal(seen[0].headers['x-agy-client-surface'], 'copilot-cli');
    assert.equal(seen[0].headers['accept-encoding'], undefined);
  });

  it('streams large and compressed retryable refusals unchanged', async () => {
    const big = Buffer.alloc(75_000, 'x');
    const s1 = await start((res) => {
      res.writeHead(429, { 'content-type': 'text/plain', 'retry-after': '2' });
      res.end(big);
    });
    const r1 = await s1.ask();
    assert.equal(r1.status, 429);
    assert.equal(r1.text.length, big.length);

    const gz = zlib.gzipSync(Buffer.from('upstream outage'));
    const s2 = await start((res) => {
      res.writeHead(500, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
      res.end(gz);
    });
    const raw = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: s2.port,
          method: 'POST',
          path: '/v1/chat/completions',
          headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(raw.status, 500);
    assert.equal(raw.headers['content-encoding'], 'gzip');
    assert.deepEqual(raw.body, gz);

    // A >64 KiB final refusal sent in a single chunk is still mapped.
    const bigFinal = `{"error":{"message":"Bad field."}}${' '.repeat(70_000)}`;
    const s3 = await start((res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(bigFinal);
    });
    const r3 = await s3.ask();
    assert.equal(r3.status, 400);
    assert.equal(r3.message, 'The gateway could not use this request: Bad field.');
  });

  it('maps a permanent broker error after a GET /v1/models 401 retry', async () => {
    const { ask } = await start((res, req) => {
      if (req.url.startsWith('/api/v1/broker/')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Device revoked', code: 'DEVICE_REVOKED' }));
        return;
      }
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'stale token' }));
    });
    const answer = await ask('/v1/models', { method: 'GET' });
    assert.equal(answer.status, 400);
    assert.match(answer.message, /You are signed out/);
  });

  it('says so when the sign-in is over', async () => {
    const { ask, proxy } = await start((res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Device was revoked', code: 'DEVICE_REVOKED' }));
    });
    proxy.invalidateAccessToken('agy_bt_x.y.z');
    const answer = await ask();
    assert.equal(answer.status, 400);
    assert.match(answer.message, /You are signed out/);
  });

  it('gives other callers the original refusal', async () => {
    const { ask } = await start(refuse(429, 'used up', { 'x-agy-block-category': 'budget' }));
    const answer = await ask(undefined, { headers: { authorization: '', 'x-agy-local-secret': SECRET } });
    assert.deepEqual([answer.status, answer.message], [429, 'used up']);
  });
});

describe('the Copilot CLI in the usage panel', () => {
  const render = (copilot) =>
    renderUsageWebviewHtml(
      { cloud: null, localSession: null },
      { state: { connected: true, port: 8787, copilot: { state: 'ready', modelCount: 2, minVersion: '1.147', hasChat: true, cli: 'ready', ...copilot } } },
    );

  it('offers the chat and the CLI', () => {
    assert.match(render({}), /data-action="openCopilotChat"[\s\S]*data-action="startCopilotCli"/);
  });

  it('shows only the CLI in editors without Copilot Chat', () => {
    const html = render({ hasChat: false });
    assert.match(html, /data-action="startCopilotCli"/);
    assert.doesNotMatch(html, /Copilot Chat/);
    assert.doesNotMatch(render({ hasChat: false, cli: 'none' }), /aria-label="GitHub Copilot"/);
  });

  it('explains why the CLI has no models', () => {
    assert.match(render({ cli: 'unreadable' }), /providers\.json has a mistake in it/);
    assert.match(render({ cli: 'name_taken' }), /another provider called company-gateway/);
    for (const html of [render({ cli: 'unreadable' }), render({ state: 'off' }), render({ state: 'connecting' })]) {
      assert.doesNotMatch(html, /data-action="startCopilotCli"/);
    }
    assert.doesNotMatch(render({ state: 'connecting' }), /aria-label="GitHub Copilot"/);
    assert.doesNotMatch(render({ hasChat: false, cli: 'unreadable', modelCount: 3 }), /3 models/);
    assert.doesNotMatch(render({ state: 'old_vscode', cli: 'none', modelCount: 3 }), /3 models/);
    assert.match(render({ hasChat: false, cli: 'ready', modelCount: 3, cliModelCount: 2 }), /2 models/);
    assert.match(render({ cli: 'unwritable' }), /providers\.json could not be updated/);
  });
});

describe('Release 2 Copilot CLI fixes (C1 CWD attribution, C9 defaultModelId, C14b/c/d)', () => {
  const opened = [];
  afterEach(async () => {
    for (const close of opened.splice(0)) await close();
  });

  it('C14b: adds modelId claude-opus-5.5 for claude-opus-5-6 and claude-opus-5.6 entries', () => {
    add({
      models: [
        { id: 'claude-opus-5-6', name: 'Opus 5.6', maxInputTokens: 200000, maxOutputTokens: 16384, supportsImages: true, supportsTools: true, effortLevels: [] },
        { id: 'claude-opus-5.6-20261201', name: 'Opus 5.6 dated', maxInputTokens: 200000, maxOutputTokens: 16384, supportsImages: true, supportsTools: true, effortLevels: [] },
        MODELS[0],
      ],
    });
    const written = read().models;
    assert.equal(written[0].modelId, 'claude-opus-5.5');
    assert.equal(written[1].modelId, 'claude-opus-5.5');
    assert.equal('modelId' in written[2], false);
  });

  it('C14c: does not write key or state marker when providers.json cannot be written', { skip: onWindows || process.getuid?.() === 0 }, () => {
    const roDir = path.join(homeDir, 'readonly-copilot');
    fs.mkdirSync(roDir, { recursive: true, mode: 0o500 });
    try {
      assert.throws(() => add({ env: { COPILOT_HOME: roDir } }));
      assert.equal(fs.existsSync(files.key), false);
      assert.equal(fs.existsSync(files.state), false);
      assert.equal(isInCopilotCli({ homeDir }), false);
    } finally {
      fs.chmodSync(roDir, 0o700);
    }
  });

  it('C9: getCopilotCliCommand prefers admin defaultModelId when available in tool-capable models', () => {
    assert.equal(
      getCopilotCliCommand({ homeDir, env: {}, models: MODELS, defaultModelId: 'plain' }),
      'copilot --model company-gateway/plain',
    );
    assert.equal(
      getCopilotCliCommand({ homeDir, env: {}, models: MODELS, defaultModelId: 'missing' }),
      'copilot --model company-gateway/gemini-4-neon',
    );
    assert.equal(
      getCopilotCliCommand({ homeDir, env: {}, models: MODELS, defaultModelId: 'no-tools' }),
      'copilot --model company-gateway/gemini-4-neon',
    );
  });

  it('C1: attributes Copilot CLI calls from token cwd and x-client-session-id without leaking VS Code window attribution', async () => {
    const projectDir = path.join(homeDir, 'payments-svc');
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:acme/payments.git\n');
    fs.writeFileSync(path.join(projectDir, '.agy-project'), 'project: payments-core\nteam: team-payments\n');

    const seen = [];
    const gateway = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        seen.push(req.headers);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${gateway.address().port}`;
    const keys = generateDeviceKeypair();
    const proxy = createLoopbackProxy({
      port: 0,
      localSecret: SECRET,
      deviceId: 'dev-cli-c1',
      privateJwk: keys.privateJwk,
      publicJwk: keys.publicJwk,
      brokerUrl: `${base}/api/v1/broker`,
      gatewayUrl: base,
      refreshToken: 'rt_1',
      accessToken: 'agy_bt_x.y.z',
      accessTokenExpiresAt: Date.now() + 600_000,
      attributionProvider: () => ({
        'X-AGY-Repo': 'acme/wrong-vscode-repo',
        'X-AGY-Team-Id': 'team-wrong-vscode',
        'X-AGY-Project': 'wrong-proj',
        'X-AGY-Programming-Language': 'css',
        'X-AGY-Conversation-Id': 'vscode-window-conv',
      }),
    });
    const { port } = await proxy.start();
    opened.push(() => proxy.stop(), () => new Promise((resolve) => gateway.close(resolve)));

    // 1. Plain key: no VS Code leakage, uses x-client-session-id
    const rPlain = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'x-client-session-id': 'cli-sess-1', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(rPlain.status, 200);
    assert.equal(seen[0]['x-agy-repo'], undefined);
    assert.equal(seen[0]['x-agy-team-id'], undefined);
    assert.equal(seen[0]['x-agy-programming-language'], undefined);
    assert.equal(seen[0]['x-agy-conversation-id'], 'cli-sess-1');
    assert.equal(seen[0]['x-agy-client-surface'], 'copilot-cli');

    // 2. Extended key with base64url(cwd): resolves .git and .agy-project from cwd
    const encodedCwd = Buffer.from(projectDir, 'utf8').toString('base64url');
    const rCwd = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}.${encodedCwd}`, 'x-client-session-id': 'cli-sess-2', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(rCwd.status, 200);
    assert.equal(seen[1]['x-agy-repo'], 'acme/payments');
    assert.equal(seen[1]['x-agy-project'], 'payments-core');
    assert.equal(seen[1]['x-agy-team-id'], 'team-payments');
    assert.equal(seen[1]['x-agy-conversation-id'], 'cli-sess-2');
    assert.equal(seen[1]['x-agy-programming-language'], undefined);

    // 3. NUL byte or missing directory in cwd segment is ignored (books to home team, no 403)
    const nulCwd = Buffer.from(`${projectDir}\0bad`, 'utf8').toString('base64url');
    const rNul = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}.${nulCwd}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(rNul.status, 200);
    assert.equal(seen[2]['x-agy-repo'], undefined);
    assert.equal(seen[2]['x-agy-team-id'], undefined);

    // 4. Wrong key with valid cwd is still 403
    const rBad = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${'0'.repeat(64)}.${encodedCwd}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(rBad.status, 403);
  });

  it('C14d: rewrites MODEL_ARMOR_RESPONSE_BLOCKED SSE events on HTTP 200 Copilot CLI streams into a clean stop', async () => {
    const gateway = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"index":0,"delta":{"content":"Partial "},"finish_reason":null}]}\n\n');
        // Send blocked event split across two chunks
        const blocked = 'data: {"error":{"code":"MODEL_ARMOR_RESPONSE_BLOCKED","message":"Response blocked by policy"}}\n\n';
        res.write(blocked.slice(0, 25));
        res.write(blocked.slice(25));
        res.end('data: {"choices":[{"index":0,"delta":{"content":"should-not-appear"}}]}\n\n');
      });
    });
    await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${gateway.address().port}`;
    const keys = generateDeviceKeypair();
    const proxy = createLoopbackProxy({
      port: 0,
      localSecret: SECRET,
      deviceId: 'dev-cli-c14d',
      privateJwk: keys.privateJwk,
      publicJwk: keys.publicJwk,
      brokerUrl: `${base}/api/v1/broker`,
      gatewayUrl: base,
      refreshToken: 'rt_1',
      accessToken: 'agy_bt_x.y.z',
      accessTokenExpiresAt: Date.now() + 600_000,
    });
    const { port } = await proxy.start();
    opened.push(() => proxy.stop(), () => new Promise((resolve) => gateway.close(resolve)));

    const resp = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(resp.status, 200);
    const body = await resp.text();
    assert.match(body, /Partial /);
    assert.match(body, /A safety check stopped this answer\. Try asking in a different way\./);
    assert.match(body, /"finish_reason":"stop"/);
    assert.match(body, /data: \[DONE\]/);
    assert.equal(body.includes('MODEL_ARMOR_RESPONSE_BLOCKED'), false);
    assert.equal(body.includes('should-not-appear'), false);
  });

  it('C1: rejects relative cwd segments (e.g. "." or "..") and invalid UTF-8 without leaking host cwd', async () => {
    const seen = [];
    const gateway = http.createServer((req, res) => {
      seen.push({ ...req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"data":[]}');
    });
    await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${gateway.address().port}`;
    const keys = generateDeviceKeypair();
    const proxy = createLoopbackProxy({
      port: 0,
      localSecret: SECRET,
      deviceId: 'dev-cli-rel',
      privateJwk: keys.privateJwk,
      publicJwk: keys.publicJwk,
      brokerUrl: `${base}/api/v1/broker`,
      gatewayUrl: base,
      refreshToken: 'rt_1',
      accessToken: 'agy_bt_x.y.z',
      accessTokenExpiresAt: Date.now() + 600_000,
    });
    const { port } = await proxy.start();
    opened.push(() => proxy.stop(), () => new Promise((resolve) => gateway.close(resolve)));

    for (const seg of [Buffer.from('.').toString('base64url'), Buffer.from('..').toString('base64url'), Buffer.from([0xff, 0xfe]).toString('base64url')]) {
      const r = await fetch(`http://127.0.0.1:${port}/v1/models`, {
        headers: { authorization: `Bearer ${KEY}.${seg}` },
      });
      assert.equal(r.status, 200);
    }
    assert.equal(seen.length, 3);
    for (const h of seen) {
      assert.equal(h['x-agy-repo'], undefined);
      assert.equal(h['x-agy-team-id'], undefined);
      assert.equal(h['x-agy-project'], undefined);
    }
  });

  it('C12 & B10: injects downgrade notice once per Copilot CLI session (SSE & JSON, safe with C14d block) and maps stopped project team errors', async () => {
    let scenario = 'sse';
    const gateway = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (scenario === 'team_err') {
          res.writeHead(403, {
            'content-type': 'application/json',
            'x-agy-error-code': 'COHORT_EXPIRED',
          });
          res.end(JSON.stringify({ error: { message: 'COHORT_EXPIRED: ended' } }));
          return;
        }
        const dgHeaders = {
          'x-agy-budget-action': 'DOWNGRADE',
          'x-agy-requested-model': 'gemini-4-neon',
          'x-agy-served-model': 'gemini-4-hydrogen',
        };
        if (scenario === 'sse_blocked') {
          res.writeHead(200, { 'content-type': 'text/event-stream', ...dgHeaders });
          res.end(
            `data: ${JSON.stringify({ error: { code: 'MODEL_ARMOR_RESPONSE_BLOCKED', message: 'blocked' } })}\n\n`,
          );
          return;
        }
        if (scenario === 'sse_toolcall') {
          res.writeHead(200, { 'content-type': 'text/event-stream', ...dgHeaders });
          res.write(
            `data: ${JSON.stringify({ id: 'cli-tc', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] }, finish_reason: null }] })}\n\n`,
          );
          res.end('data: [DONE]\n\n');
          return;
        }
        if (scenario === 'json_empty') {
          const payload = JSON.stringify({
            id: 'cli-je',
            choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'tool_calls' }],
          });
          res.writeHead(200, { 'content-type': 'application/json', ...dgHeaders });
          res.end(payload);
          return;
        }
        if (scenario === 'json') {
          const payload = JSON.stringify({
            id: 'cli-j1',
            choices: [{ index: 0, message: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }],
          });
          res.writeHead(200, { 'content-type': 'application/json', ...dgHeaders });
          res.end(payload);
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', ...dgHeaders });
        res.write(
          `data: ${JSON.stringify({ id: 'cli-s1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Hello CLI' }, finish_reason: null }] })}\n\n`,
        );
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${gateway.address().port}`;
    const keys = generateDeviceKeypair();
    const proxy = createLoopbackProxy({
      port: 0,
      localSecret: SECRET,
      deviceId: 'dev-cli-r3',
      privateJwk: keys.privateJwk,
      publicJwk: keys.publicJwk,
      brokerUrl: `${base}/api/v1/broker`,
      gatewayUrl: base,
      refreshToken: 'rt_1',
      accessToken: 'agy_bt_x.y.z',
      accessTokenExpiresAt: Date.now() + 600_000,
    });
    const { port } = await proxy.start();
    opened.push(() => proxy.stop(), () => new Promise((resolve) => gateway.close(resolve)));

    const call = (sessionId) =>
      fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${KEY}`,
          'content-type': 'application/json',
          ...(sessionId ? { 'x-client-session-id': sessionId } : {}),
        },
        body: '{}',
      });

    // SSE: injected once for sess-1, emitted before first real frame
    const s1 = await (await call('sess-1')).text();
    const noticeIdx = s1.indexOf('Your budget is nearly used up, so Gemini 4 Hydrogen answers.');
    const realIdx = s1.indexOf('Hello CLI');
    assert.ok(noticeIdx >= 0 && realIdx > noticeIdx);

    const s2 = await (await call('sess-1')).text();
    assert.equal(s2.includes('Your budget is nearly used up'), false);

    // No session ID -> never inject
    const sNoId = await (await call()).text();
    assert.equal(sNoId.includes('Your budget is nearly used up'), false);

    // C14d block as first event -> blocked message returned without prepending downgrade notice
    scenario = 'sse_blocked';
    const sb = await (await call('sess-blocked')).text();
    assert.match(sb, /A safety check stopped this answer\. Try asking in a different way\./);
    assert.equal(sb.includes('Your budget is nearly used up'), false);

    // Non-streaming JSON
    scenario = 'json';
    const j1 = await (await call('sess-json')).json();
    assert.equal(
      j1.choices[0].message.content,
      'Your budget is nearly used up, so Gemini 4 Hydrogen answers.\n\nDone.',
    );

    // Tool-call-only SSE does not inject downgrade text or consume the once-per-conversation slot
    scenario = 'sse_toolcall';
    const stc = await (await call('sess-tc')).text();
    assert.equal(stc.includes('Your budget is nearly used up'), false);
    scenario = 'sse';
    const stcFollow = await (await call('sess-tc')).text();
    assert.ok(stcFollow.includes('Your budget is nearly used up, so Gemini 4 Hydrogen answers.'));

    // Empty-string non-stream JSON content (common alongside tool_calls) is not rewritten
    scenario = 'json_empty';
    const je = await (await call('sess-je')).json();
    assert.equal(je.choices[0].message.content, '');

    // B10: stopped project team mapped to HTTP 400 with plain text
    scenario = 'team_err';
    const te = await call('sess-team');
    assert.equal(te.status, 400);
    const teJson = await te.json();
    assert.equal(
      teJson.error.message,
      'This repository charges a project team you cannot use any more. Ask the project owner, or remove .agy-project.',
    );
  });
});
