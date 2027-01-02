import './own_home.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { afterEach, beforeEach, describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { CLAUDE_ICON_PATH, renderClaudeIconSvg } = require('../src/brand.js');
const {
  deriveClaudeCodeKey,
  getApiKeyHelperCommand,
  inspectClaudeCodeConfig,
  normalizeClaudeCodeSettings,
  removeClaudeCodeConfig,
  syncClaudeCodeConfig,
} = require('../src/claudeCode.js');
const { deriveCopilotCliKey } = require('../src/copilotCli.js');
const {
  applyGatewayConfig,
  getBackupPaths,
  isManagedByExtension,
  revertGatewayConfig,
} = require('../src/configBackup.js');
const { generateDeviceKeypair } = require('../src/dpopCrypto.js');
const { TEXT, describeProblem, readErrorMessage } = require('../src/gatewayProblems.js');
const { createLoopbackProxy } = require('../src/loopbackProxy.js');
const { acquireSessionLease } = require('../src/sessionLease.js');
const { runUninstallHook } = require('../src/uninstallHook.js');
const { renderUsageWebviewHtml } = require('../src/usageWebview.js');

const onWindows = process.platform === 'win32';
const SECRET = '0123456789abcdef';
const KEY = crypto.createHmac('sha256', SECRET).update('claude-code').digest('hex');
const COPILOT_KEY = deriveCopilotCliKey(SECRET);

let homeDir;
let files;
let savedClaudeEnv;

beforeEach(() => {
  savedClaudeEnv = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy claude's home "));
  const own = path.join(homeDir, '.config', 'antigravity');
  files = {
    key: path.join(own, 'claude-code.key'),
    state: path.join(own, 'claude-code.json'),
    folder: path.join(homeDir, '.claude'),
    settings: path.join(homeDir, '.claude', 'settings.json'),
  };
});

afterEach(() => {
  if (savedClaudeEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedClaudeEnv;
  fs.rmSync(homeDir, { recursive: true, force: true });
});

const sync = (changes = {}) =>
  syncClaudeCodeConfig({
    homeDir,
    env: {},
    port: 8787,
    localSecret: SECRET,
    settings: { enabled: true },
    ...changes,
  });

const readJson = (file = files.settings) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeRaw = (content, file = files.settings) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const modeOf = (file) => fs.statSync(file).mode & 0o777;

describe('Claude Code config sync and restore', () => {
  it('derives HMAC-SHA256 key, sets 0600 key/state, and executes apiKeyHelper with cwd', () => {
    assert.equal(deriveClaudeCodeKey(SECRET), KEY);
    assert.notEqual(KEY, COPILOT_KEY);

    const res = sync({
      settings: {
        enabled: true,
        defaultModelId: 'claude-sonnet-5-5',
        smallTaskModelId: 'claude-haiku-5-5',
        opusModelId: 'claude-opus-5-5',
        sonnetModelId: 'claude-sonnet-5-5',
        disableNonessentialTraffic: true,
      },
    });
    assert.deepEqual(res, {
      status: 'ready',
      path: files.settings,
      defaultModelId: 'claude-sonnet-5-5',
    });

    const written = readJson();
    assert.equal(written.apiKeyHelper, getApiKeyHelperCommand(files.key, process.platform));
    assert.deepEqual(written.env, {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787',
      CLAUDE_CODE_API_KEY_HELPER_TTL_MS: '60000',
      ANTHROPIC_CUSTOM_HEADERS: 'X-AGY-Client-Surface: claude-code',
      ANTHROPIC_MODEL: 'claude-sonnet-5-5',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-5-5',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-5',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });

    if (!onWindows) {
      assert.equal(modeOf(files.key), 0o600);
      assert.equal(modeOf(files.state), 0o600);
      assert.equal(modeOf(files.settings), 0o600);
    }

    const shown = onWindows
      ? execFileSync('cmd.exe', ['/d', '/s', '/c', `"${written.apiKeyHelper}"`], {
          windowsVerbatimArguments: true,
        })
      : execFileSync('sh', ['-c', written.apiKeyHelper]);
    assert.equal(
      shown.toString().trim(),
      `${KEY}.${Buffer.from(process.cwd(), 'utf8').toString('base64url')}`,
    );

    const everything = [files.key, files.state, files.settings]
      .map((file) => fs.readFileSync(file, 'utf8'))
      .join('\n');
    assert.equal(everything.includes(SECRET), false);
    assert.equal(fs.readFileSync(files.settings, 'utf8').includes(KEY), false);

    const state = readJson(files.state);
    assert.equal(state.settingsPath, files.settings);
    assert.equal(state.original, null);
    assert.deepEqual(state.managedTopKeys, ['apiKeyHelper']);
    assert.ok(state.managedEnvKeys.includes('ANTHROPIC_BASE_URL'));
    assert.ok(state.managedEnvKeys.includes('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'));
    assert.deepEqual(state.previousValues, {});
  });

  it('formats POSIX and Windows apiKeyHelper commands identically to Copilot CLI shape', () => {
    sync({ platform: 'linux' });
    assert.match(
      readJson().apiKeyHelper,
      /^sh -c 'printf "%s\.%s\\n" "\$\(cat "\$1"\)" "\$\(printf "%s" "\$\(pwd\)" \| base64 \| tr "\+\/" "-_" \| tr -d "=\\n"\)"' _ '.*agy claude'\\''s home .*claude-code\.key'$/,
    );

    sync({ platform: 'win32' });
    assert.equal(
      readJson().apiKeyHelper,
      getApiKeyHelperCommand(files.key, 'win32'),
    );
    assert.ok(readJson().apiKeyHelper.includes('ELECTRON_RUN_AS_NODE=1'));
    assert.ok(readJson().apiKeyHelper.includes(process.execPath));
    assert.equal(/powershell/i.test(readJson().apiKeyHelper), false);
    for (const bad of ['\0', '\r', '\n', '%', '"', '\u2018', '\u2019', '\u201A', '\u201B']) {
      assert.throws(() => getApiKeyHelperCommand(`C:\\Users\\Ann${bad}s\\claude-code.key`, 'win32'));
    }
  });

  it('avoids rewriting files when content is unchanged', () => {
    sync({ settings: { enabled: true, defaultModelId: 'claude-sonnet-5-5' } });
    const old = new Date('2026-01-01T00:00:00Z');
    for (const file of [files.key, files.state, files.settings]) fs.utimesSync(file, old, old);

    assert.equal(sync({ settings: { enabled: true, defaultModelId: 'claude-sonnet-5-5' } }).status, 'ready');
    for (const file of [files.key, files.state, files.settings]) {
      assert.equal(fs.statSync(file).mtimeMs, old.getTime(), file);
    }
  });

  it('clears optional model IDs and disableNonessentialTraffic and restores previousValues', () => {
    const original = JSON.stringify(
      {
        theme: 'dark',
        env: {
          FOO: 'bar',
          ANTHROPIC_MODEL: 'user-preferred-model',
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'user-opus',
        },
      },
      null,
      2,
    );
    writeRaw(original);

    sync({
      settings: {
        enabled: true,
        defaultModelId: 'gw-sonnet',
        smallTaskModelId: 'gw-haiku',
        disableNonessentialTraffic: true,
      },
    });
    assert.equal(readJson().env.ANTHROPIC_MODEL, 'gw-sonnet');
    assert.equal(readJson().env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'gw-haiku');
    assert.equal(readJson().env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'user-opus');
    assert.equal(readJson().env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
    assert.deepEqual(readJson(files.state).previousValues, {
      'env.ANTHROPIC_MODEL': 'user-preferred-model',
    });

    // Clear optional values while staying enabled
    sync({
      settings: {
        enabled: true,
        defaultModelId: null,
        smallTaskModelId: '  ',
        disableNonessentialTraffic: false,
      },
    });
    assert.equal(readJson().env.ANTHROPIC_MODEL, 'user-preferred-model');
    assert.equal('ANTHROPIC_DEFAULT_HAIKU_MODEL' in readJson().env, false);
    assert.equal('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC' in readJson().env, false);
    assert.equal(readJson().env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'user-opus');
    assert.equal(readJson().env.FOO, 'bar');
    assert.deepEqual(readJson(files.state).previousValues, {});
  });

  it('restores Go-written env.<KEY> previousValues byte-for-byte and reads nested/legacy formats', () => {
    const original = '{\r\n\t"theme" : "dark",\r\n\t"env": { "ANTHROPIC_MODEL": "orig-model", "KEEP": "yes" }\r\n}';
    writeRaw(
      JSON.stringify(
        {
          theme: 'dark',
          apiKeyHelper: getApiKeyHelperCommand(files.key, 'linux'),
          env: {
            ANTHROPIC_MODEL: 'corp-model',
            ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787',
            CLAUDE_CODE_API_KEY_HELPER_TTL_MS: '60000',
            ANTHROPIC_CUSTOM_HEADERS: 'X-AGY-Client-Surface: claude-code',
            KEEP: 'yes',
          },
        },
        null,
        2,
      ) + '\n',
    );
    writeRaw(
      JSON.stringify({
        settingsPath: files.settings,
        original,
        managedEnvKeys: [
          'ANTHROPIC_BASE_URL',
          'CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
          'ANTHROPIC_CUSTOM_HEADERS',
          'ANTHROPIC_MODEL',
        ],
        managedTopKeys: ['apiKeyHelper'],
        previousValues: { 'env.ANTHROPIC_MODEL': 'orig-model' },
      }),
      files.state,
    );
    writeRaw(`${KEY}\n`, files.key);

    const removed = removeClaudeCodeConfig({ homeDir, env: {} });
    assert.equal(removed.removed, true);
    assert.equal(fs.readFileSync(files.settings, 'utf8'), original);
    assert.equal(fs.existsSync(files.state), false);
    assert.equal(fs.existsSync(files.key), false);

    // Nested and legacy bare previousValues restore & delete cleanly during sync and conflict checks
    for (const [label, previousValues, expectedRemaining] of [
      [
        'dotted',
        { 'env.ANTHROPIC_MODEL': 'dotted-prev', 'env.ANTHROPIC_CUSTOM_HEADERS': 'X-Saved: 1' },
        { 'env.ANTHROPIC_CUSTOM_HEADERS': 'X-Saved: 1' },
      ],
      [
        'nested',
        { env: { ANTHROPIC_MODEL: 'nested-prev', ANTHROPIC_CUSTOM_HEADERS: 'X-Saved: 1' } },
        { env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Saved: 1' } },
      ],
      [
        'legacy',
        { ANTHROPIC_MODEL: 'legacy-prev', ANTHROPIC_CUSTOM_HEADERS: 'X-Saved: 1' },
        { ANTHROPIC_CUSTOM_HEADERS: 'X-Saved: 1' },
      ],
    ]) {
      writeRaw(
        JSON.stringify({
          apiKeyHelper: getApiKeyHelperCommand(files.key, process.platform),
          env: {
            ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787',
            ANTHROPIC_CUSTOM_HEADERS: 'X-Saved: 1',
            ANTHROPIC_MODEL: 'corp-model',
          },
        }),
      );
      writeRaw(
        JSON.stringify({
          settingsPath: files.settings,
          original: null,
          managedEnvKeys: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL'],
          managedTopKeys: ['apiKeyHelper'],
          previousValues,
        }),
        files.state,
      );
      const res = sync({ settings: { enabled: true, defaultModelId: null } });
      assert.equal(res.status, 'ready', label);
      assert.equal(readJson().env.ANTHROPIC_MODEL, `${label}-prev`, label);
      assert.deepEqual(readJson(files.state).previousValues, expectedRemaining, label);

      // Different ANTHROPIC_CUSTOM_HEADERS still conflicts
      const cur = readJson();
      cur.env.ANTHROPIC_CUSTOM_HEADERS = 'X-Different: 2';
      writeRaw(JSON.stringify(cur));
      assert.equal(sync().status, 'skipped_conflict', label);
      fs.rmSync(files.state, { force: true });
      fs.rmSync(files.settings, { force: true });
    }
  });

  it('honors absolute CLAUDE_CONFIG_DIR and ignores relative paths', () => {
    const customDir = path.join(homeDir, 'custom-claude');
    fs.mkdirSync(files.folder, { recursive: true });
    const res = sync({ env: { CLAUDE_CONFIG_DIR: customDir } });
    const customFile = path.join(customDir, 'settings.json');
    assert.equal(res.path, customFile);
    assert.equal(fs.existsSync(customFile), true);
    assert.equal(fs.existsSync(files.settings), false);

    // Subsequent sync without env reuses state.settingsPath
    sync({ env: {}, port: 9123 });
    assert.equal(readJson(customFile).env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9123');

    removeClaudeCodeConfig({ homeDir, env: {} });
    assert.equal(fs.existsSync(customFile), false);
    assert.equal(fs.existsSync(customDir), true, 'custom directory must not be deleted');
    assert.equal(fs.existsSync(files.folder), true, 'unused default folder stays intact');

    // Relative CLAUDE_CONFIG_DIR falls back to ~/.claude/settings.json
    const relRes = sync({ env: { CLAUDE_CONFIG_DIR: 'relative/claude' } });
    assert.equal(relRes.path, files.settings);
    assert.equal(fs.existsSync(files.settings), true);
  });

  it('skips foreign apiKeyHelper, ANTHROPIC_BASE_URL, or ANTHROPIC_CUSTOM_HEADERS conflicts', () => {
    const conflicts = [
      '{"apiKeyHelper":"/usr/local/bin/my-key-helper"}',
      JSON.stringify({ apiKeyHelper: `/usr/bin/env cat '${files.key}'` }),
      '{"env":{"ANTHROPIC_BASE_URL":"https://api.other.example"}}',
      '{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:80.evil.example"}}',
      '{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:8787/extra"}}',
      '{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:4000"}}',
      '{"apiKeyHelper":"","env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:4000"}}',
      '{"env":{"ANTHROPIC_CUSTOM_HEADERS":"X-Other: 1"}}',
    ];
    for (const raw of conflicts) {
      writeRaw(raw);
      const res = sync();
      assert.equal(res.status, 'skipped_conflict', raw);
      assert.equal(res.path, files.settings);
      assert.equal(fs.readFileSync(files.settings, 'utf8'), raw);
      assert.equal(fs.existsSync(files.key), false);
      assert.equal(fs.existsSync(files.state), false);
    }

    // Empty or null apiKeyHelper alone is allowed and recorded under bare top-level key
    for (const raw of ['{"apiKeyHelper":""}', '{"apiKeyHelper":null}']) {
      writeRaw(raw);
      assert.equal(sync().status, 'ready', raw);
      assert.equal(Object.prototype.hasOwnProperty.call(readJson(files.state).previousValues, 'apiKeyHelper'), true);
      removeClaudeCodeConfig({ homeDir, env: {} });
      assert.equal(fs.readFileSync(files.settings, 'utf8'), raw);
      fs.rmSync(files.settings, { force: true });
    }

    // Loopback ANTHROPIC_BASE_URL without state recovers when apiKeyHelper matches our exact command
    writeRaw(
      JSON.stringify({
        apiKeyHelper: getApiKeyHelperCommand(files.key, process.platform),
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000' },
      }),
    );
    assert.equal(sync().status, 'ready');
    removeClaudeCodeConfig({ homeDir, env: {} });

    // Also skips conflict if the user replaces our apiKeyHelper while signed in
    assert.equal(sync().status, 'ready');
    const replaced = JSON.stringify({
      ...readJson(),
      apiKeyHelper: '/usr/local/bin/custom-helper',
    });
    writeRaw(replaced);
    assert.equal(sync({ port: 9001 }).status, 'skipped_conflict');
    assert.equal(fs.readFileSync(files.settings, 'utf8'), replaced);
  });

  it('skips invalid JSON or non-object settings/env without touching the file', () => {
    for (const raw of ['{ invalid', '[]', '123', '{"env":"bad"}', '{"env":null}', '{"env":[]}']) {
      writeRaw(raw);
      const res = sync();
      assert.equal(res.status, 'skipped_invalid');
      assert.equal(fs.readFileSync(files.settings, 'utf8'), raw);
      assert.equal(fs.existsSync(files.key), false);
      assert.equal(fs.existsSync(files.state), false);
    }
  });

  it('preserves symlinks and file permissions across sync and restore', { skip: onWindows }, () => {
    const target = path.join(homeDir, 'dotfiles', 'claude-settings.json');
    const original = '{"theme":  "light"}\n';
    writeRaw(original, target);
    fs.chmodSync(target, 0o640);
    fs.mkdirSync(files.folder, { recursive: true });
    fs.symlinkSync(target, files.settings);

    assert.equal(sync().status, 'ready');
    assert.equal(fs.lstatSync(files.settings).isSymbolicLink(), true);
    assert.equal(modeOf(target), 0o640);
    assert.equal(readJson(target).env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8787');

    removeClaudeCodeConfig({ homeDir });
    assert.equal(fs.lstatSync(files.settings).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(target, 'utf8'), original);
  });

  it('restores original file byte-for-byte when unmodified, and preserves unrelated user edits', () => {
    const original = '{\n\t"permissions": { "allow": ["Read"] },\n\t"hooks": {},\n\t"theme": "dark",\n\t"mcpServers": { "docs": {} },\n\t"env": { "KEEP": "yes" }\n}';
    writeRaw(original);
    sync({ settings: { enabled: true, defaultModelId: 'gw-sonnet' } });
    assert.equal(readJson().theme, 'dark');
    assert.equal(readJson().env.KEEP, 'yes');
    assert.deepEqual(readJson().permissions, { allow: ['Read'] });

    removeClaudeCodeConfig({ homeDir });
    assert.equal(fs.readFileSync(files.settings, 'utf8'), original);
    assert.equal(fs.existsSync(files.key), false);
    assert.equal(fs.existsSync(files.state), false);

    // User adds another key while signed in -> selective removal + previousValues restore
    const withModel = JSON.stringify({ env: { ANTHROPIC_MODEL: 'orig-model', KEEP: 'yes' } });
    writeRaw(withModel);
    sync({ settings: { enabled: true, defaultModelId: 'gw-sonnet' } });
    const edited = readJson();
    edited.theme = 'solarized';
    edited.env.ADDED_BY_USER = '1';
    writeRaw(JSON.stringify(edited, null, 2));

    removeClaudeCodeConfig({ homeDir });
    assert.deepEqual(readJson(), {
      theme: 'solarized',
      env: {
        ANTHROPIC_MODEL: 'orig-model',
        KEEP: 'yes',
        ADDED_BY_USER: '1',
      },
    });
  });

  it('deletes settings.json and empty ~/.claude when original was null, and handles missing state fallback', () => {
    sync();
    assert.equal(sync({ settings: { enabled: false } }).status, 'disabled');
    assert.equal(fs.existsSync(files.settings), false);
    assert.equal(fs.existsSync(files.folder), false);
    assert.equal(fs.existsSync(files.key), false);
    assert.equal(fs.existsSync(files.state), false);

    // Keeps ~/.claude when another file is inside
    sync();
    writeRaw('{}', path.join(files.folder, 'other.json'));
    removeClaudeCodeConfig({ homeDir });
    assert.deepEqual(fs.readdirSync(files.folder), ['other.json']);

    // Missing state fallback removes our config only when apiKeyHelper points to our key
    sync();
    fs.rmSync(files.state);
    removeClaudeCodeConfig({ homeDir, env: {} });
    assert.equal(fs.existsSync(files.settings), false);

    // Preserves when active lease is held and preserveIfLeaseHeld is true
    sync();
    acquireSessionLease({ homeDir, windowId: 'win-1', pid: process.pid, port: 8787, ownsProxy: true });
    const skipped = removeClaudeCodeConfig({ homeDir, preserveIfLeaseHeld: true });
    assert.equal(skipped.skipped, true);
    assert.equal(fs.existsSync(files.key), true);
    assert.equal(fs.existsSync(files.settings), true);

    // Cleans up empty env object only when we created it
    fs.rmSync(path.join(homeDir, '.config', 'antigravity', 'vscode-leases'), { recursive: true, force: true });
    removeClaudeCodeConfig({ homeDir });
    writeRaw('{"theme":"dark"}');
    sync();
    const withExtra = readJson();
    withExtra.added = true;
    writeRaw(JSON.stringify(withExtra));
    removeClaudeCodeConfig({ homeDir });
    assert.deepEqual(readJson(), { theme: 'dark', added: true });
  });

  it('inspects status without leaking key bytes and normalizes settings fail-closed', () => {
    assert.equal(inspectClaudeCodeConfig({ homeDir }).status, 'disabled');
    sync({ settings: { enabled: true, defaultModelId: 'claude-sonnet-5-5' } });
    const info = inspectClaudeCodeConfig({ homeDir });
    assert.equal(info.status, 'ready');
    assert.equal(info.configured, true);
    assert.equal(info.defaultModelId, 'claude-sonnet-5-5');
    assert.equal(JSON.stringify(info).includes(KEY), false);
    assert.equal(JSON.stringify(info).includes(SECRET), false);

    assert.equal(normalizeClaudeCodeSettings(null), null);
    assert.equal(normalizeClaudeCodeSettings({}).enabled, false);
    assert.equal(normalizeClaudeCodeSettings({ enabled: true, defaultModelId: ' m1 ' }).defaultModelId, 'm1');
  });

  it('cleans up via revertGatewayConfig and uninstallHook while respecting standalone Go CLI metadata', () => {
    const silent = { info() {}, warn() {} };
    applyGatewayConfig({ homeDir, port: 8787, localSecret: SECRET, allowedModels: [] });
    sync();
    revertGatewayConfig({ homeDir });
    assert.equal(fs.existsSync(files.key), false);
    assert.equal(fs.existsSync(files.settings), false);

    // Still clears gateway manifest when settings.json cannot be read as a file
    applyGatewayConfig({ homeDir, port: 8787, localSecret: SECRET, allowedModels: [] });
    sync();
    fs.rmSync(files.settings);
    fs.mkdirSync(files.settings);
    const rev = revertGatewayConfig({ homeDir });
    assert.equal(isManagedByExtension({ homeDir }), false);
    assert.ok(rev.claudeCodeWarning);
    fs.rmSync(files.settings, { recursive: true, force: true });

    // uninstallHook cleans up Claude Code config when managed by extension
    applyGatewayConfig({ homeDir, port: 8787, localSecret: SECRET, allowedModels: [] });
    sync();
    const un1 = runUninstallHook({ homeDir, logger: silent });
    assert.equal(un1.reverted, true);
    assert.equal(fs.existsSync(files.key), false);
    assert.equal(fs.existsSync(files.settings), false);

    // uninstallHook skips Claude Code removal when standalone Go CLI owns metadata.json
    const paths = getBackupPaths(homeDir);
    writeRaw('{"owner":"go-cli"}', paths.goMetadataPath);
    sync();
    const un2 = runUninstallHook({ homeDir, logger: silent });
    assert.equal(un2.skipped, true);
    assert.equal(fs.existsSync(files.key), true);
    assert.equal(fs.existsSync(files.settings), true);
  });
});

describe('Claude Code at the loopback proxy and gateway problems', () => {
  const opened = [];
  afterEach(async () => {
    for (const close of opened.splice(0)) await close();
  });

  async function start(answer, proxyOptions = {}) {
    const seen = [];
    const gateway = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString(),
        });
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
      deviceId: 'dev-cc-1',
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
    opened.push(
      () => proxy.stop(),
      () => new Promise((resolve) => gateway.close(resolve)),
    );
    const ask = async (
      pathName = '/v1/messages',
      { method = 'POST', headers = { 'x-api-key': KEY }, body } = {},
    ) => {
      const response = await fetch(`http://127.0.0.1:${port}${pathName}`, {
        method,
        headers,
        ...(method === 'POST' ? { body: body ?? '{"model":"claude-sonnet-5-5"}' } : {}),
      });
      const text = await response.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // Not JSON
      }
      return { status: response.status, text, json, headers: response.headers };
    };
    return { ask, seen, alerts, proxy, port, base };
  }

  const refuse = (status, message, headers = {}) => (res) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify({ error: { message } }));
  };

  it('accepts x-api-key and Bearer, strips inbound auth, overwrites surface, and strips accept-encoding', async () => {
    const { port, ask, seen } = await start((res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"id":"msg_1"}');
    });

    const r1 = await ask('/v1/messages', {
      headers: {
        'x-api-key': KEY,
        'api-key': 'leak-azure-key',
        'x-agy-client-surface': 'antigravity-ide',
        'accept-encoding': 'gzip, br',
        'x-goog-api-key': 'leak-me-not',
        'x-litellm-api-key': 'leak-litellm-key',
        'content-type': 'application/json',
      },
    });
    assert.equal(r1.status, 200);
    assert.equal(seen[0].headers['x-agy-client-surface'], 'claude-code');
    assert.equal(seen[0].headers['api-key'], undefined);
    assert.equal(seen[0].headers['x-api-key'], undefined);
    assert.equal(seen[0].headers['x-goog-api-key'], undefined);
    assert.equal(seen[0].headers['x-litellm-api-key'], undefined);
    assert.equal(seen[0].headers['accept-encoding'], undefined);
    assert.equal(seen[0].headers.authorization, 'Bearer agy_bt_x.y.z');
    assert.equal(JSON.stringify(seen[0].headers).includes(KEY), false);

    const r2 = await ask('/v1/messages/count_tokens', {
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    });
    assert.equal(r2.status, 200);
    assert.equal(seen[1].headers['x-agy-client-surface'], 'claude-code');

    const r3 = await ask('/v1/models', { method: 'GET' });
    assert.equal(r3.status, 200);

    // Keeps X-AGY-Client-Surface even when Connection tries to strip it
    const status = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/v1/messages',
          headers: {
            'x-api-key': KEY,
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
    assert.equal(seen[3].headers['x-agy-client-surface'], 'claude-code');
    assert.equal(seen[3].headers['accept-encoding'], undefined);
  });

  it('enforces strict route allowlist and rejects X-AGY-Local-Secret or wrong keys', async () => {
    const { ask, seen } = await start(refuse(200, 'reached'));
    const blocked = [
      ['/healthz', { method: 'GET' }],
      ['/healthz', { method: 'GET', headers: { 'x-api-key': `${KEY}.${Buffer.from(homeDir).toString('base64url')}` } }],
      ['/healthz', { method: 'GET', headers: { authorization: `Bearer ${KEY}` } }],
      ['/healthz', { method: 'GET', headers: { authorization: `Bearer ${COPILOT_KEY}` } }],
      ['/_agy_connect/health', { method: 'GET' }],
      ['/_agy_connect/health', { method: 'GET', headers: { authorization: `Bearer ${KEY}` } }],
      ['/_agy_connect/health', { method: 'GET', headers: { authorization: `Bearer ${COPILOT_KEY}` } }],
      ['/v1/chat/completions', {}],
      ['/v1/responses', {}],
      ['/_agy_connect/usage', { method: 'GET' }],
      ['/_agy_connect/topup', {}],
      ['/agy-otel/v1/logs', {}],
      ['/v1/messages', { method: 'GET' }],
      ['/v1/models', { method: 'POST' }],
      ['/v1/messages', { headers: { 'x-api-key': SECRET } }],
      ['/v1/messages', { headers: { 'x-api-key': COPILOT_KEY } }],
      ['/v1/messages', { headers: { authorization: `Bearer ${COPILOT_KEY}` } }],
      ['/v1/messages', { headers: { 'x-api-key': KEY, 'x-agy-local-secret': 'wrong' } }],
      ['/v1/messages', { headers: { 'x-api-key': KEY, 'x-agy-local-secret': '' } }],
      ['/v1/messages', { headers: { 'x-api-key': KEY, origin: 'https://evil.example' } }],
    ];
    for (const [pathName, opts] of blocked) {
      const res = await ask(pathName, opts);
      assert.equal(res.status, 403, `${pathName} ${JSON.stringify(opts)}`);
      assert.ok(res.json && typeof res.json.error === 'string', `${pathName} must return JSON error`);
    }

    // Health checks remain 200 when unauthenticated or carrying X-AGY-Local-Secret
    for (const healthPath of ['/healthz', '/_agy_connect/health']) {
      const unauth = await ask(healthPath, { method: 'GET', headers: {} });
      assert.equal(unauth.status, 200, healthPath);
      assert.deepEqual(unauth.json, { ok: true }, healthPath);

      const authed = await ask(healthPath, {
        method: 'GET',
        headers: { 'x-agy-local-secret': SECRET },
      });
      assert.equal(authed.status, 200, healthPath);
      assert.equal(authed.json.deviceId, 'dev-cc-1', healthPath);

      const authedWithDerived = await ask(healthPath, {
        method: 'GET',
        headers: { 'x-agy-local-secret': SECRET, 'x-api-key': KEY },
      });
      assert.equal(authedWithDerived.status, 200, healthPath);
      assert.equal(authedWithDerived.json.deviceId, 'dev-cc-1', healthPath);
    }
    assert.equal(seen.length, 0);
  });

  it('attributes cwd without leaking VS Code workspace headers', async () => {
    const projectDir = path.join(homeDir, 'billing-svc');
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, '.git', 'config'),
      '[remote "origin"]\n\turl = git@github.com:acme/billing.git\n',
    );
    fs.writeFileSync(path.join(projectDir, '.agy-project'), 'project: billing-core\nteam: team-billing\n');

    const { ask, seen } = await start(
      (res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      },
      {
        attributionProvider: () => ({
          'X-AGY-Repo': 'acme/wrong-vscode-repo',
          'X-AGY-Team-Id': 'team-wrong',
          'X-AGY-Project': 'wrong-project',
        }),
      },
    );

    const encodedCwd = Buffer.from(projectDir, 'utf8').toString('base64url');
    const r = await ask('/v1/messages', {
      headers: { 'x-api-key': `${KEY}.${encodedCwd}`, 'content-type': 'application/json' },
    });
    assert.equal(r.status, 200);
    assert.equal(seen[0].headers['x-agy-repo'], 'acme/billing');
    assert.equal(seen[0].headers['x-agy-project'], 'billing-core');
    assert.equal(seen[0].headers['x-agy-team-id'], 'team-billing');
    assert.equal(seen[0].headers['x-agy-client-surface'], 'claude-code');
  });

  it('maps final refusals to Anthropic 402/400 JSON and passes through 401, retryable 429/5xx, compressed, and >64 KiB', async () => {
    const prob = describeProblem({
      statusCode: 403,
      body: JSON.stringify({ error: { message: 'CLAUDE_CODE_DISABLED: off' } }),
    });
    assert.equal(prob.isFinal, true);
    assert.equal(prob.listChanged, true);
    assert.equal(prob.text, TEXT.claudeCodeOff);

    const budgetMsg = 'You have used your $25.00 budget for today.';
    const sBudget = await start(refuse(429, budgetMsg, { 'x-agy-block-category': 'budget' }));
    const rBudget = await sBudget.ask();
    assert.equal(rBudget.status, 402);
    assert.deepEqual(rBudget.json, {
      type: 'error',
      error: {
        type: 'rate_limit_error',
        message: `${budgetMsg} You can ask for more in the AI Enterprise Gateway panel.`,
      },
    });
    assert.equal(sBudget.alerts[0].clientSurface, 'claude-code');

    const sOff = await start(refuse(403, 'CLAUDE_CODE_DISABLED: off'));
    const rOff = await sOff.ask();
    assert.equal(rOff.status, 400);
    assert.deepEqual(rOff.json, {
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'Your admin has turned off Claude Code for company models.',
      },
    });

    // Nested FastAPI HTTPException detail objects and Claude Code wording for shared refusal reasons
    assert.equal(
      readErrorMessage({ detail: { type: 'error', error: { message: 'nested detail msg' } } }),
      'nested detail msg',
    );
    assert.equal(readErrorMessage({ detail: { message: 'object detail msg' } }), 'object detail msg');
    const nestedOff = await start((res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          detail: { type: 'error', error: { message: 'CLAUDE_CODE_DISABLED: off' } },
        }),
      );
    });
    const rNestedOff = await nestedOff.ask();
    assert.equal(rNestedOff.status, 400);
    assert.equal(rNestedOff.json.error.message, TEXT.claudeCodeOff);

    for (const [status, msg, hdrs, wantSub] of [
      [403, 'NON_ANTIGRAVITY_CLIENT_BLOCKED: no', {}, 'Ask your admin about Claude Code.'],
      [400, 'TOOL_SCHEMA_LIMIT_EXCEEDED: too many', {}, 'Claude Code has more tools switched on'],
      [403, 'TOOL_BLOCKED: bash', { 'x-agy-block-category': 'tool_policy' }, 'tool that Claude Code wants to use'],
    ]) {
      const s = await start(refuse(status, msg, hdrs));
      const r = await s.ask();
      assert.equal(r.status, 400, msg);
      assert.ok(r.json.error.message.includes(wantSub), r.json.error.message);
      assert.equal(r.json.error.message.includes('Copilot'), false, r.json.error.message);
    }

    // 401 and retryable 429/503 stream unchanged
    for (const [status, msg] of [
      [401, 'expired'],
      [429, 'Too many calls are running at once.'],
      [503, 'busy'],
    ]) {
      const s = await start(refuse(status, msg, { 'retry-after': '2' }));
      const r = await s.ask();
      assert.equal(r.status, status);
      assert.equal(r.json.error.message, msg);
    }

    // Compressed 403 streams unchanged
    const gz = zlib.gzipSync(Buffer.from('{"error":{"message":"CLAUDE_CODE_DISABLED"}}'));
    const sGz = await start((res) => {
      res.writeHead(403, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(gz);
    });
    const rawGz = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: sGz.port,
          method: 'POST',
          path: '/v1/messages',
          headers: { 'x-api-key': KEY, 'content-type': 'application/json' },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(rawGz.status, 403);
    assert.deepEqual(rawGz.body, gz);

    // >64 KiB 400 streams unchanged for claude-code
    const big = `{"error":{"message":"Bad field."}}${' '.repeat(70_000)}`;
    const sBig = await start((res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(big);
    });
    const rBig = await sBig.ask();
    assert.equal(rBig.status, 400);
    assert.equal(rBig.text.length, big.length);
  });

  it('forwards claudeCodeSettings on token refresh and usageTracker refresh', async () => {
    const received = [];
    const { proxy } = await start(
      (res, req) => {
        if (req.url === '/api/v1/broker/token') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              accessToken: 'agy_bt_new.tok.sig',
              expiresIn: 600,
              claudeCodeSettings: {
                enabled: true,
                defaultModelId: 'claude-sonnet-5-5',
                smallTaskModelId: null,
                opusModelId: null,
                sonnetModelId: null,
                disableNonessentialTraffic: true,
              },
            }),
          );
          return;
        }
        if (req.url.startsWith('/api/v1/broker/me/usage')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              claudeCodeSettings: {
                enabled: true,
                defaultModelId: 'claude-opus-5-5',
                disableNonessentialTraffic: false,
              },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      },
      {
        accessToken: null,
        accessTokenExpiresAt: null,
        onClaudeCodeSettings: (settings) => received.push(settings),
      },
    );

    await proxy.getValidAccessToken();
    assert.equal(received.length, 1);
    assert.equal(received[0].defaultModelId, 'claude-sonnet-5-5');

    const snap = await proxy.usageTracker.refreshCloud({ force: true });
    assert.deepEqual(snap.cloud.claudeCodeSettings, {
      enabled: true,
      defaultModelId: 'claude-opus-5-5',
      smallTaskModelId: null,
      opusModelId: null,
      sonnetModelId: null,
      disableNonessentialTraffic: false,
    });
  });
});

describe('Claude Code in brand and usage webview', () => {
  const render = (claudeCode) =>
    renderUsageWebviewHtml(
      { cloud: null, localSession: null },
      { state: { connected: true, port: 8787, claudeCode } },
    );

  it('exports the canonical Claude SVG mark and renders Connection tab card states', () => {
    const svg = renderClaudeIconSvg(16);
    assert.ok(svg.includes('viewBox="0 0 24 24"'));
    assert.ok(svg.includes('class="claude-svg"'));
    assert.ok(svg.includes(CLAUDE_ICON_PATH));

    const readyHtml = render({
      enabled: true,
      status: 'ready',
      defaultModelId: 'claude-sonnet-5-5',
    });
    assert.match(readyHtml, /aria-label="Claude Code"/);
    assert.ok(readyHtml.includes('Ready'));
    assert.ok(readyHtml.includes('claude-sonnet-5-5'));
    assert.ok(readyHtml.includes('data-action="open-claude-code"'));
    assert.ok(readyHtml.includes('class="claude-svg"'));

    const conflictHtml = render({
      enabled: true,
      status: 'skipped_conflict',
      path: '/home/dev/.claude/settings.json',
    });
    assert.match(conflictHtml, /aria-label="Claude Code"/);
    assert.ok(conflictHtml.includes('Config skipped'));
    assert.ok(conflictHtml.includes('ANTHROPIC_BASE_URL'));
    assert.ok(conflictHtml.includes('apiKeyHelper'));
    assert.equal(conflictHtml.includes('data-action="open-claude-code"'), false);

    const invalidHtml = render({
      enabled: true,
      status: 'skipped_invalid',
    });
    assert.ok(invalidHtml.includes('Config skipped'));
    assert.equal(invalidHtml.includes('data-action="open-claude-code"'), false);

    assert.equal(render(null).includes('aria-label="Claude Code"'), false);
    assert.equal(render({ enabled: false, status: 'disabled' }).includes('aria-label="Claude Code"'), false);
  });

  it('handleOpenClaudeCode shows an existing Claude Code terminal without sending claude again', async () => {
    const daemon = http.createServer((req, res) => {
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (url.pathname === '/_agy_connect/health') {
        const { computeHealthProof } = require('../src/loopbackProxy.js');
        const nonce = req.headers['x-agy-health-nonce'];
        const hdrs = { 'content-type': 'application/json' };
        if (typeof nonce === 'string' && nonce) {
          hdrs['X-AGY-Health-Proof'] = computeHealthProof(SECRET, nonce);
        }
        res.writeHead(200, hdrs);
        if (req.headers['x-agy-local-secret'] !== SECRET) {
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.end(
          JSON.stringify({
            status: 'ok',
            deviceId: 'dev-cc-term',
            userEmail: 'dev@example.com',
            gatewayUrl: 'https://gw.example.com',
            tokenExpiresInSec: 600,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => daemon.listen(0, '127.0.0.1', resolve));
    const daemonPort = daemon.address().port;

    applyGatewayConfig({ homeDir, port: daemonPort, localSecret: SECRET });

    const existingCalls = [];
    const existingTerminal = {
      name: 'Claude Code',
      show: () => existingCalls.push('show'),
      sendText: (text) => existingCalls.push(`send:${text}`),
    };
    const createdTerminals = [];
    const windowStub = {
      terminals: [{ name: 'bash' }, existingTerminal],
      createTerminal: (opts) => {
        const calls = [];
        const term = {
          name: opts.name,
          calls,
          show: () => calls.push('show'),
          sendText: (text) => calls.push(`send:${text}`),
        };
        createdTerminals.push(term);
        return term;
      },
      createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
      registerUriHandler: () => ({ dispose() {} }),
      registerWebviewViewProvider: () => ({ dispose() {} }),
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
    };
    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      ThemeColor: class ThemeColor {
        constructor(id) {
          this.id = id;
        }
      },
      MarkdownString: class MarkdownString {
        constructor(value) {
          this.value = value;
        }
      },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => (key === 'localPort' ? daemonPort : def),
        }),
      },
      window: windowStub,
      extensions: { getExtension: () => null },
      commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
      env: { openExternal: async () => true },
      Uri: { parse: (s) => ({ toString: () => s }) },
    };
    const secrets = new Map();
    const mockContext = {
      subscriptions: [],
      secrets: {
        get: async (k) => secrets.get(k),
        store: async (k, v) => secrets.set(k, v),
        delete: async (k) => secrets.delete(k),
      },
    };

    const origLoad = Module._load;
    const extPath = require.resolve('../src/extension.js');
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };
    delete require.cache[extPath];
    const ext = require('../src/extension.js');
    try {
      await ext.activate(mockContext, { homeDir });
      assert.equal(ext.isExtensionConnected(), true);

      await ext.handleOpenClaudeCode(mockContext);
      assert.deepEqual(existingCalls, ['show']);
      assert.equal(createdTerminals.length, 0);

      windowStub.terminals = [{ name: 'bash' }];
      await ext.handleOpenClaudeCode(mockContext);
      assert.equal(createdTerminals.length, 1);
      assert.equal(createdTerminals[0].name, 'Claude Code');
      assert.deepEqual(createdTerminals[0].calls, ['show', 'send:claude']);
    } finally {
      try {
        await ext.deactivate();
      } finally {
        Module._load = origLoad;
        delete require.cache[extPath];
        await new Promise((resolve) => daemon.close(resolve));
      }
    }
  });
});
