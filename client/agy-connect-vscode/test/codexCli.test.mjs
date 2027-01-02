import './own_home.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { afterEach, beforeEach, describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { OPENAI_ICON_PATH, renderOpenAiIconSvg } = require('../src/brand.js');
const { deriveClaudeCodeKey } = require('../src/claudeCode.js');
const {
  PREV_LINE_PREFIX,
  PROVIDER_BEGIN_MARKER,
  PROVIDER_END_MARKER,
  ROOT_BEGIN_MARKER,
  ROOT_END_MARKER,
  buildCodexModelsCatalog,
  deriveCodexKey,
  escapeTomlString,
  getCodexAuthCommand,
  inspectCodexConfig,
  normalizeCodexSettings,
  removeCodexConfig,
  syncCodexConfig,
} = require('../src/codexCli.js');
const { deriveCopilotCliKey } = require('../src/copilotCli.js');
const { createCopilotProvider } = require('../src/copilotProvider.js');
const {
  applyGatewayConfig,
  getBackupPaths,
  isManagedByExtension,
  revertGatewayConfig,
} = require('../src/configBackup.js');
const { generateDeviceKeypair } = require('../src/dpopCrypto.js');
const { TEXT, describeProblem } = require('../src/gatewayProblems.js');
const { createLoopbackProxy } = require('../src/loopbackProxy.js');
const { acquireSessionLease } = require('../src/sessionLease.js');
const { runUninstallHook } = require('../src/uninstallHook.js');
const { renderUsageWebviewHtml } = require('../src/usageWebview.js');

const onWindows = process.platform === 'win32';
const SECRET = '0123456789abcdef';
const KEY = crypto.createHmac('sha256', SECRET).update('codex').digest('hex');
const CLAUDE_KEY = deriveClaudeCodeKey(SECRET);
const COPILOT_KEY = deriveCopilotCliKey(SECRET);

function parseTomlWithPython(tomlText) {
  const res = spawnSync(
    'python3',
    ['-c', 'import json, sys, tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())))'],
    { input: tomlText, encoding: 'utf8' },
  );
  if (res.error || res.status !== 0) {
    return null;
  }
  return JSON.parse(res.stdout);
}

const hasPythonTomllib = parseTomlWithPython('ok = true\n')?.ok === true;

let homeDir;
let files;
let savedCodexEnv;

beforeEach(() => {
  savedCodexEnv = process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy codex's home "));
  const own = path.join(homeDir, '.config', 'antigravity');
  files = {
    key: path.join(own, 'codex.key'),
    catalog: path.join(own, 'codex-models.json'),
    state: path.join(own, 'codex.json'),
    folder: path.join(homeDir, '.codex'),
    config: path.join(homeDir, '.codex', 'config.toml'),
  };
});

afterEach(() => {
  if (savedCodexEnv === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = savedCodexEnv;
  fs.rmSync(homeDir, { recursive: true, force: true });
});

const SAMPLE_MODELS = [
  {
    id: 'gpt-5-codex',
    name: 'GPT-5 Codex',
    maxInputTokens: 200000,
    maxOutputTokens: 50000,
    effortLevels: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  },
];

const sync = (changes = {}) =>
  syncCodexConfig({
    homeDir,
    env: {},
    port: 8787,
    localSecret: SECRET,
    settings: { enabled: true },
    models: SAMPLE_MODELS,
    ...changes,
  });

const readText = (file = files.config) => fs.readFileSync(file, 'utf8');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeRaw = (content, file = files.config) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const modeOf = (file) => fs.statSync(file).mode & 0o777;

describe('Codex config sync and restore', () => {
  it('derives HMAC-SHA256 key, sets 0600 permissions, writes valid TOML, and runs POSIX auth helper', () => {
    assert.equal(deriveCodexKey(SECRET), KEY);
    assert.notEqual(KEY, CLAUDE_KEY);
    assert.notEqual(KEY, COPILOT_KEY);

    const res = sync({
      settings: {
        enabled: true,
        defaultModelId: 'gpt-5-codex',
        reasoningEffort: 'high',
      },
    });
    assert.deepEqual(res, {
      status: 'ready',
      path: files.config,
      defaultModelId: 'gpt-5-codex',
    });

    const toml = readText();
    assert.ok(toml.startsWith(`${ROOT_BEGIN_MARKER}\n`));
    assert.ok(toml.includes(`${ROOT_END_MARKER}\n`));
    assert.ok(toml.includes(`${PROVIDER_BEGIN_MARKER}\n`));
    assert.ok(toml.trimEnd().endsWith(PROVIDER_END_MARKER));

    // Must omit forbidden fields when [auth] is configured
    assert.equal(toml.includes('requires_openai_auth'), false);
    assert.equal(toml.includes('env_key'), false);
    assert.equal(toml.includes('experimental_bearer_token'), false);
    assert.ok(toml.includes('wire_api = "responses"'));
    assert.ok(toml.includes('supports_websockets = false'));
    assert.ok(toml.includes('http_headers = { "X-AGY-Client-Surface" = "codex" }'));
    assert.ok(toml.includes('timeout_ms = 5000'));
    assert.ok(toml.includes('refresh_interval_ms = 60000'));

    if (!onWindows) {
      assert.equal(modeOf(files.key), 0o600);
      assert.equal(modeOf(files.catalog), 0o600);
      assert.equal(modeOf(files.state), 0o600);
      assert.equal(modeOf(files.config), 0o600);
    }

    if (hasPythonTomllib) {
      const parsed = parseTomlWithPython(toml);
      assert.equal(parsed.model_provider, 'company_gateway');
      assert.equal(parsed.model, 'gpt-5-codex');
      assert.equal(parsed.model_reasoning_effort, 'high');
      assert.equal(parsed.model_catalog_json, files.catalog);
      const provider = parsed.model_providers.company_gateway;
      assert.equal(provider.name, 'AI Enterprise Gateway');
      assert.equal(provider.base_url, 'http://127.0.0.1:8787/v1');
      assert.equal(provider.wire_api, 'responses');
      assert.equal(provider.supports_websockets, false);
      assert.deepEqual(provider.http_headers, { 'X-AGY-Client-Surface': 'codex' });
      assert.equal('requires_openai_auth' in provider, false);
      assert.equal('env_key' in provider, false);
      assert.equal('experimental_bearer_token' in provider, false);
      assert.equal(provider.auth.timeout_ms, 5000);
      assert.equal(provider.auth.refresh_interval_ms, 60000);

      if (!onWindows) {
        assert.equal(provider.auth.command, '/bin/sh');
        assert.equal(provider.auth.args.at(-1), files.key);
        const shown = execFileSync(provider.auth.command, provider.auth.args);
        assert.equal(
          shown.toString('utf8').trim(),
          `${KEY}.${Buffer.from(process.cwd(), 'utf8').toString('base64url')}`,
        );
      }
    } else if (!onWindows) {
      const auth = getCodexAuthCommand(files.key, 'linux');
      const shown = execFileSync(auth.command, auth.args);
      assert.equal(
        shown.toString('utf8').trim(),
        `${KEY}.${Buffer.from(process.cwd(), 'utf8').toString('base64url')}`,
      );
    }

    // Secret and key isolation
    for (const file of [files.key, files.catalog, files.state, files.config]) {
      assert.equal(readText(file).includes(SECRET), false, file);
    }
    for (const file of [files.catalog, files.state, files.config]) {
      assert.equal(readText(file).includes(KEY), false, file);
    }

    const state = readJson(files.state);
    assert.deepEqual(state, {
      configPath: files.config,
      catalogPath: files.catalog,
      original: null,
      managedRootKeys: ['model_provider', 'model', 'model_reasoning_effort', 'model_catalog_json'],
      commentedLines: [],
    });
  });

  it('uses CLM-safe process.execPath helper on Windows (no inline PowerShell) and rejects unsafe characters', () => {
    const winKey = 'C:\\Users\\Ann O\'Neil\\.config\\antigravity\\codex.key';
    const winAuth = getCodexAuthCommand(winKey, 'win32');
    assert.equal(winAuth.command, process.execPath);
    assert.equal(winAuth.args[0], '-e');
    assert.equal(winAuth.args[2], winKey);
    assert.equal(/powershell/i.test(JSON.stringify(winAuth)), false);

    // Electron executable prefers installed agy-connect.exe print-key when present,
    // and otherwise writes a 0600 (user-SID ACL'd) .cmd wrapper invoked via cmd.exe /d /c
    // with zero inner double quotes (avoiding CreateProcess \" escaping) and zero PowerShell.
    const agyAuth = getCodexAuthCommand(winKey, 'win32', {
      nodeExecPath: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      existsSyncFn: (p) => p === 'C:\\Program Files\\Antigravity\\agy-connect.exe',
    });
    assert.equal(agyAuth.command, 'C:\\Program Files\\Antigravity\\agy-connect.exe');
    assert.deepEqual(agyAuth.args, ['print-key', '--surface', 'codex', '--key-file', winKey]);

    const syntheticElectron = getCodexAuthCommand(winKey, 'win32', {
      nodeExecPath: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      existsSyncFn: () => false,
      writeWrapper: false,
    });
    assert.equal(syntheticElectron.command, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(syntheticElectron.args, [
      '/d',
      '/c',
      "C:\\Users\\Ann O'Neil\\.config\\antigravity\\codex-print-key.cmd",
    ]);

    const electronKey = path.join(homeDir, "Ann O'Neil", '.config', 'antigravity', 'codex.key');
    const aclCalls = [];
    const electronAuth = getCodexAuthCommand(electronKey, 'win32', {
      nodeExecPath: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      existsSyncFn: () => false,
      writeWrapper: true,
      lockWindowsAclFn: (target, opts) =>
        aclCalls.push({ target, isDirectory: Boolean(opts && opts.isDirectory) }),
    });
    assert.equal(electronAuth.command, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(electronAuth.args.slice(0, 2), ['/d', '/c']);
    assert.equal(electronAuth.args.includes('/s'), false);
    assert.equal(electronAuth.args.some((a) => a.includes('"')), false);
    assert.equal(/powershell/i.test(JSON.stringify(electronAuth)), false);
    const wrapperPath = electronAuth.args[2];
    assert.ok(wrapperPath.endsWith('codex-print-key.cmd'));
    const wrapperText = fs.readFileSync(wrapperPath, 'utf8');
    assert.ok(wrapperText.includes('setlocal disabledelayedexpansion'));
    assert.ok(wrapperText.includes('set "ELECTRON_RUN_AS_NODE=1"'));
    assert.ok(wrapperText.includes('"C:\\Program Files\\Microsoft VS Code\\Code.exe"'));
    assert.equal(aclCalls.some((c) => !c.isDirectory), true);
    if (!onWindows) {
      assert.equal(fs.statSync(wrapperPath).mode & 0o777, 0o600);
    }
    const aclCountAfterFirst = aclCalls.length;
    getCodexAuthCommand(electronKey, 'win32', {
      nodeExecPath: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      existsSyncFn: () => false,
      writeWrapper: true,
      lockWindowsAclFn: (target, opts) =>
        aclCalls.push({ target, isDirectory: Boolean(opts && opts.isDirectory) }),
    });
    assert.equal(aclCalls.length, aclCountAfterFirst);

    for (const badCmd of ['&', '(', ')', '^', '|']) {
      assert.throws(() =>
        getCodexAuthCommand(`C:\\Users\\Ann${badCmd}s\\codex.key`, 'win32', {
          nodeExecPath: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
          existsSyncFn: () => false,
          writeWrapper: false,
        }),
      );
    }

    // Reject NUL, CR, LF, %, and Unicode single-quote delimiters on Windows.
    for (const bad of ['\0', '\r', '\n', '%', '\u2018', '\u2019', '\u201A', '\u201B']) {
      assert.throws(
        () => getCodexAuthCommand(`C:\\Users\\Ann${bad}s\\codex.key`, 'win32'),
      );
    }

    assert.equal(
      escapeTomlString('C:\\a\\b"c\nd\te\r\f\b\x01'),
      'C:\\\\a\\\\b\\"c\\nd\\te\\r\\f\\b\\u0001',
    );

    sync({ platform: 'win32' });
    const toml = readText();
    assert.ok(toml.includes(`command = ${JSON.stringify(process.execPath)}`));
    assert.equal(/powershell/i.test(toml), false);
    if (hasPythonTomllib) {
      const parsed = parseTomlWithPython(toml);
      assert.equal(parsed.model_providers.company_gateway.auth.command, process.execPath);
      assert.equal(parsed.model_providers.company_gateway.auth.args.length, 3);
      assert.equal(parsed.model_providers.company_gateway.auth.args[2], files.key);
    }

    // syncCodexConfig returns skipped_invalid without creating files when homeDir contains U+2019 on Windows.
    const badWinHome = path.join(os.tmpdir(), `agy-codex-\u2019-${crypto.randomUUID()}`);
    const badRes = syncCodexConfig({
      homeDir: badWinHome,
      env: {},
      platform: 'win32',
      port: 8787,
      localSecret: SECRET,
      settings: { enabled: true },
      models: SAMPLE_MODELS,
    });
    assert.equal(badRes.status, 'skipped_invalid');
    assert.equal(fs.existsSync(badWinHome), false);

    // Byte-for-byte parity anchor for the Windows provider block.
    const fixedHome = path.join(homeDir, 'parity');
    const fixedRes = syncCodexConfig({
      homeDir: fixedHome,
      env: {},
      platform: 'win32',
      port: 8787,
      localSecret: SECRET,
      settings: { enabled: true },
      models: [],
    });
    assert.equal(fixedRes.status, 'ready');
    const fixedToml = fs.readFileSync(fixedRes.path, 'utf8');
    const fixedKey = path.join(fixedHome, '.config', 'antigravity', 'codex.key');
    const fixedAuth = getCodexAuthCommand(fixedKey, 'win32');
    const wantProviderBlock = [
      PROVIDER_BEGIN_MARKER,
      '[model_providers.company_gateway]',
      'name = "AI Enterprise Gateway"',
      'base_url = "http://127.0.0.1:8787/v1"',
      'wire_api = "responses"',
      'supports_websockets = false',
      'http_headers = { "X-AGY-Client-Surface" = "codex" }',
      '',
      '[model_providers.company_gateway.auth]',
      `command = ${JSON.stringify(fixedAuth.command)}`,
      `args = [${fixedAuth.args.map((a) => JSON.stringify(a)).join(', ')}]`,
      'timeout_ms = 5000',
      'refresh_interval_ms = 60000',
      PROVIDER_END_MARKER,
    ].join('\n');
    assert.ok(fixedToml.includes(wantProviderBlock), fixedToml);

    // Backslash inside homeDir on POSIX must also survive TOML escaping and /bin/sh execution
    if (!onWindows) {
      const weirdHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy\\quote"dollar$x '));
      try {
        const weirdRes = syncCodexConfig({
          homeDir: weirdHome,
          env: {},
          port: 8787,
          localSecret: SECRET,
          settings: { enabled: true },
          models: [],
        });
        assert.equal(weirdRes.status, 'ready');
        const weirdToml = fs.readFileSync(weirdRes.path, 'utf8');
        if (hasPythonTomllib) {
          const parsed = parseTomlWithPython(weirdToml);
          const { command, args } = parsed.model_providers.company_gateway.auth;
          const out = execFileSync(command, args).toString('utf8').trim();
          assert.equal(out, `${KEY}.${Buffer.from(process.cwd(), 'utf8').toString('base64url')}`);
        }
      } finally {
        fs.rmSync(weirdHome, { recursive: true, force: true });
      }
    }
  });

  it('builds codex-models.json catalog accurately and omits model_catalog_json when models are empty', () => {
    const catalog = buildCodexModelsCatalog([
      {
        id: 'gpt-5-codex',
        name: 'GPT-5 Codex',
        maxInputTokens: 200000,
        maxOutputTokens: 50000,
        effortLevels: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      },
      {
        id: 'gpt-5-codex',
        name: 'Duplicate ignored',
        contextWindow: 1000,
      },
      {
        modelId: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        contextWindow: 192000,
        effortLevels: ['low', 'xhigh', 'max'],
      },
      {
        id: 'fast-model',
        name: 'Fast Model',
        effortLevels: [],
      },
      {
        id: 'no-tools-camel',
        name: 'No Tools Camel',
        supportsTools: false,
      },
      {
        id: 'no-tools-snake',
        display_name: 'No Tools Snake',
        supports_tools: false,
      },
      {
        id: 'minimal-model',
      },
      {
        id: 'medium-default-model',
        effortLevels: ['low', 'medium', 'high'],
      },
    ]);
    assert.deepEqual(catalog, {
      models: [
        {
          slug: 'gpt-5-codex',
          display_name: 'GPT-5 Codex',
          description: 'Company-approved model routed via AI Enterprise Gateway',
          context_window: 250000,
          default_reasoning_level: 'medium',
          supported_reasoning_levels: [
            { effort: 'low', description: 'Fast responses with lighter reasoning' },
            { effort: 'medium', description: 'Balanced speed and reasoning depth' },
            { effort: 'high', description: 'Deeper reasoning for complex tasks' },
          ],
        },
        {
          slug: 'gemini-4-neon',
          display_name: 'Gemini 4 Neon',
          description: 'Company-approved model routed via AI Enterprise Gateway',
          context_window: 192000,
          default_reasoning_level: 'low',
          supported_reasoning_levels: [
            { effort: 'low', description: 'Fast responses with lighter reasoning' },
            { effort: 'xhigh', description: 'Maximum reasoning depth for the hardest tasks' },
          ],
        },
        {
          slug: 'fast-model',
          display_name: 'Fast Model',
          description: 'Company-approved model routed via AI Enterprise Gateway',
          context_window: 128000,
        },
        {
          slug: 'minimal-model',
          display_name: 'minimal-model',
          description: 'Company-approved model routed via AI Enterprise Gateway',
          context_window: 128000,
          default_reasoning_level: 'medium',
          supported_reasoning_levels: [
            { effort: 'low', description: 'Fast responses with lighter reasoning' },
            { effort: 'medium', description: 'Balanced speed and reasoning depth' },
            { effort: 'high', description: 'Deeper reasoning for complex tasks' },
          ],
        },
        {
          slug: 'medium-default-model',
          display_name: 'medium-default-model',
          description: 'Company-approved model routed via AI Enterprise Gateway',
          context_window: 128000,
          default_reasoning_level: 'medium',
          supported_reasoning_levels: [
            { effort: 'low', description: 'Fast responses with lighter reasoning' },
            { effort: 'medium', description: 'Balanced speed and reasoning depth' },
            { effort: 'high', description: 'Deeper reasoning for complex tasks' },
          ],
        },
      ],
    });
    assert.equal(buildCodexModelsCatalog([]), null);

    // Sync with models creates catalog, then sync with empty models removes it and omits model_catalog_json
    sync({ models: SAMPLE_MODELS });
    assert.equal(fs.existsSync(files.catalog), true);
    assert.ok(readText().includes('model_catalog_json = '));
    assert.equal(readJson(files.catalog).models[0].context_window, 250000);

    sync({ models: [] });
    assert.equal(fs.existsSync(files.catalog), false);
    assert.equal(readText().includes('model_catalog_json'), false);
    assert.equal(readJson(files.state).catalogPath, null);
    assert.equal(readJson(files.state).managedRootKeys.includes('model_catalog_json'), false);
  });

  it('honors absolute CODEX_HOME and rejects relative paths', () => {
    const customDir = path.join(homeDir, 'custom-codex');
    fs.mkdirSync(files.folder, { recursive: true });
    const res = sync({ env: { CODEX_HOME: customDir } });
    const customFile = path.join(customDir, 'config.toml');
    assert.equal(res.path, customFile);
    assert.equal(fs.existsSync(customFile), true);
    assert.equal(fs.existsSync(files.config), false);

    // Subsequent sync without env reuses state.configPath
    sync({ env: {}, port: 9123 });
    assert.ok(readText(customFile).includes('http://127.0.0.1:9123/v1'));

    removeCodexConfig({ homeDir, env: {} });
    assert.equal(fs.existsSync(customFile), false);
    assert.equal(fs.existsSync(customDir), true, 'custom directory must not be deleted');
    assert.equal(fs.existsSync(files.folder), true, 'unused default folder stays intact');

    // Relative CODEX_HOME falls back to ~/.codex/config.toml
    const relRes = sync({ env: { CODEX_HOME: 'relative/codex' } });
    assert.equal(relRes.path, files.config);
    assert.equal(fs.existsSync(files.config), true);
  });

  it('places ROOT block above first table, PROVIDER at bottom, and comments/uncomments prior root keys cleanly', () => {
    const original = [
      '# User preferences',
      'model_provider = "openai" # keep comment',
      '  model = "o3"',
      'model_reasoning_effort = "low"',
      'approval_policy = "on-request"',
      '',
      '[profiles.dev]',
      'model = "profile-specific-model"',
      '',
      '[tui]',
      'theme = "dark"',
      '',
    ].join('\n');
    writeRaw(original);

    const res = sync({
      settings: { enabled: true, defaultModelId: 'gpt-5-codex', reasoningEffort: 'high' },
    });
    assert.equal(res.status, 'ready');
    const active = readText();

    const rootEndIdx = active.indexOf(ROOT_END_MARKER);
    const firstTableIdx = active.indexOf('[profiles.dev]');
    const providerBeginIdx = active.indexOf(PROVIDER_BEGIN_MARKER);
    assert.ok(rootEndIdx < firstTableIdx, 'ROOT block must sit above first [table]');
    assert.ok(providerBeginIdx > firstTableIdx, 'PROVIDER block must sit below existing tables');

    assert.ok(active.includes(`${PREV_LINE_PREFIX}model_provider = "openai" # keep comment`));
    assert.ok(active.includes(`${PREV_LINE_PREFIX}  model = "o3"`));
    assert.ok(active.includes(`${PREV_LINE_PREFIX}model_reasoning_effort = "low"`));
    assert.ok(active.includes('approval_policy = "on-request"'));
    // Table-scoped `model` must remain untouched
    assert.ok(active.includes('[profiles.dev]\nmodel = "profile-specific-model"'));

    if (hasPythonTomllib) {
      const parsed = parseTomlWithPython(active);
      assert.equal(parsed.model_provider, 'company_gateway');
      assert.equal(parsed.model, 'gpt-5-codex');
      assert.equal(parsed.model_reasoning_effort, 'high');
      assert.equal(parsed.approval_policy, 'on-request');
      assert.equal(parsed.profiles.dev.model, 'profile-specific-model');
      assert.equal(parsed.tui.theme, 'dark');
    }

    assert.deepEqual(readJson(files.state).commentedLines, [
      { key: 'model_provider', originalLine: 'model_provider = "openai" # keep comment' },
      { key: 'model', originalLine: '  model = "o3"' },
      { key: 'model_reasoning_effort', originalLine: 'model_reasoning_effort = "low"' },
    ]);

    // Re-syncing identical config must not rewrite files or double-prefix comments
    const old = new Date('2026-01-01T00:00:00Z');
    for (const file of [files.key, files.catalog, files.state, files.config]) {
      fs.utimesSync(file, old, old);
    }
    assert.equal(
      sync({ settings: { enabled: true, defaultModelId: 'gpt-5-codex', reasoningEffort: 'high' } }).status,
      'ready',
    );
    for (const file of [files.key, files.catalog, files.state, files.config]) {
      assert.equal(fs.statSync(file).mtimeMs, old.getTime(), file);
    }
    assert.equal(readText().includes(`${PREV_LINE_PREFIX}${PREV_LINE_PREFIX}`), false);

    // Clearing optional model and reasoningEffort restores user's prior lines while keeping model_provider
    sync({ settings: { enabled: true, defaultModelId: null, reasoningEffort: null } });
    const cleared = readText();
    assert.ok(cleared.includes('\n  model = "o3"\n'));
    assert.ok(cleared.includes('\nmodel_reasoning_effort = "low"\n'));
    assert.ok(cleared.includes(`${PREV_LINE_PREFIX}model_provider = "openai" # keep comment`));
    if (hasPythonTomllib) {
      const parsed = parseTomlWithPython(cleared);
      assert.equal(parsed.model_provider, 'company_gateway');
      assert.equal(parsed.model, 'o3');
      assert.equal(parsed.model_reasoning_effort, 'low');
    }
    assert.deepEqual(readJson(files.state).commentedLines, [
      { key: 'model_provider', originalLine: 'model_provider = "openai" # keep comment' },
    ]);

    // Removing restores original byte-for-byte
    const removed = removeCodexConfig({ homeDir, env: {} });
    assert.equal(removed.removed, true);
    assert.equal(readText(), original);
    assert.equal(fs.existsSync(files.key), false);
    assert.equal(fs.existsSync(files.catalog), false);
    assert.equal(fs.existsSync(files.state), false);
  });

  it('skips unmanaged company_gateway conflicts, unbalanced markers, and invalid UTF-8', () => {
    const conflicts = [
      '[model_providers.company_gateway]\nname = "Mine"\n',
      '[model_providers.company_gateway.auth]\ncommand = "/bin/echo"\n',
      '[model_providers."company_gateway"] # inline\nname = "Quoted"\n',
      "[[model_providers.'company_gateway']]\nname = 'Array'\n",
      'model_providers.company_gateway.base_url = "https://other.example/v1"\n',
      '[model_providers]\ncompany_gateway = { name = "Inline" }\n',
      `${ROOT_BEGIN_MARKER}\nmodel_provider = "company_gateway"\n`,
      `${ROOT_END_MARKER}\n`,
      `${ROOT_END_MARKER}\n${ROOT_BEGIN_MARKER}\n`,
      `${ROOT_BEGIN_MARKER}\n${ROOT_END_MARKER}\n${ROOT_BEGIN_MARKER}\n${ROOT_END_MARKER}\n`,
      `${PROVIDER_BEGIN_MARKER}\n[model_providers.company_gateway]\n`,
      `${ROOT_BEGIN_MARKER}\n${PROVIDER_BEGIN_MARKER}\n${ROOT_END_MARKER}\n${PROVIDER_END_MARKER}\n`,
      `${ROOT_BEGIN_MARKER}\n[model_providers.company_gateway]\n${ROOT_END_MARKER}\n`,
    ];
    for (const raw of conflicts) {
      writeRaw(raw);
      const res = sync();
      assert.equal(res.status, 'skipped_conflict', raw);
      assert.equal(readText(), raw, raw);
      assert.equal(fs.existsSync(files.key), false, raw);
      assert.equal(fs.existsSync(files.state), false, raw);
      assert.equal(inspectCodexConfig({ homeDir }).status, 'skipped_conflict', raw);
    }

    // Invalid UTF-8 returns skipped_invalid without modifying file
    fs.mkdirSync(files.folder, { recursive: true });
    const badBytes = Buffer.from([0xff, 0xfe, 0x00, 0x80]);
    fs.writeFileSync(files.config, badBytes);
    assert.equal(sync().status, 'skipped_invalid');
    assert.deepEqual(fs.readFileSync(files.config), badBytes);
    assert.equal(inspectCodexConfig({ homeDir }).status, 'skipped_invalid');

    // Text inside a multiline TOML string does not trigger a false conflict
    const multiline = 'note = """\n[model_providers.company_gateway]\n"""\n';
    writeRaw(multiline);
    assert.equal(sync().status, 'ready');
    removeCodexConfig({ homeDir });
    assert.equal(readText(), multiline);

    // Single quoted table key containing a literal dot is not a conflict
    const quotedDot = '["model_providers.company_gateway"]\nname = "LiteralDot"\n';
    writeRaw(quotedDot);
    assert.equal(sync().status, 'ready');
    removeCodexConfig({ homeDir });
    assert.equal(readText(), quotedDot);
  });

  it('drops shadowed or duplicate # agy-managed-prev root keys when user adds an active root key while signed in', () => {
    writeRaw('model = "o3"\n');
    sync({ settings: { enabled: true, defaultModelId: 'gpt-5-codex' } });

    // User adds an active `model` key alongside `# agy-managed-prev: model = "o3"`.
    const withActive = readText().replace(
      `${PREV_LINE_PREFIX}model = "o3"`,
      `${PREV_LINE_PREFIX}model = "o3"\n${PREV_LINE_PREFIX}model = "stale-dup"\nmodel = "o4-mini"`,
    );
    writeRaw(withActive);

    // Re-syncing keeps only the user's new active key commented out (no duplicate key or stale prev).
    assert.equal(sync({ settings: { enabled: true, defaultModelId: 'gpt-5-codex' } }).status, 'ready');
    const resynced = readText();
    assert.equal(resynced.includes('model = "o3"'), false, resynced);
    assert.equal(resynced.includes('stale-dup'), false, resynced);
    assert.ok(resynced.includes(`${PREV_LINE_PREFIX}model = "o4-mini"`), resynced);

    // Removing restores only `model = "o4-mini"`.
    removeCodexConfig({ homeDir });
    assert.equal(readText(), 'model = "o4-mini"\n');

    // Direct remove when user added active key alongside `# agy-managed-prev:` also keeps valid TOML.
    fs.rmSync(files.config, { force: true });
    writeRaw('model = "o3"\n');
    sync({ settings: { enabled: true, defaultModelId: 'gpt-5-codex' } });
    writeRaw(
      readText().replace(
        `${PREV_LINE_PREFIX}model = "o3"`,
        `${PREV_LINE_PREFIX}model = "o3"\nmodel = "claude"`,
      ),
    );
    removeCodexConfig({ homeDir });
    assert.equal(readText(), 'model = "claude"\n');
    if (hasPythonTomllib) {
      assert.deepEqual(parseTomlWithPython(readText()), { model: 'claude' });
    }

    // Duplicate `# agy-managed-prev:` lines without an active key keep only the first.
    fs.rmSync(files.config, { force: true });
    writeRaw('model = "first"\n');
    sync({ settings: { enabled: true, defaultModelId: 'gpt-5-codex' } });
    writeRaw(
      readText().replace(
        `${PREV_LINE_PREFIX}model = "first"`,
        `${PREV_LINE_PREFIX}model = "first"\n${PREV_LINE_PREFIX}model = "second"`,
      ),
    );
    removeCodexConfig({ homeDir });
    assert.equal(readText(), 'model = "first"\n');
  });

  it('copilotProvider passes raw /v1/models entries to onList so omitted effort_levels and default_effort stay intact for Codex', async () => {
    const rawData = [
      { id: 'omitted-efforts' },
      { id: 'empty-efforts', effort_levels: [] },
      { id: 'default-medium', effort_levels: ['low', 'medium', 'high'] },
      { id: 'no-tools', supports_tools: false },
    ];
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: rawData }));
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    try {
      let receivedRaw = null;
      const provider = createCopilotProvider({
        vscodeApi: {
          version: '1.150.0',
          EventEmitter: class {
            constructor() { this.event = () => ({ dispose() {} }); }
            fire() {}
            dispose() {}
          },
        },
        getConnection: () => ({ port: srv.address().port, localSecret: SECRET, account: 'dev-1' }),
        onList: (_models, raw) => { receivedRaw = raw; },
      });
      await provider.refresh();
      assert.deepEqual(receivedRaw, rawData);
      const catalog = buildCodexModelsCatalog(receivedRaw);
      assert.deepEqual(
        catalog.models.map((m) => ({
          slug: m.slug,
          def: m.default_reasoning_level ?? null,
          levels: (m.supported_reasoning_levels || []).map((l) => l.effort),
        })),
        [
          { slug: 'omitted-efforts', def: 'medium', levels: ['low', 'medium', 'high'] },
          { slug: 'empty-efforts', def: null, levels: [] },
          { slug: 'default-medium', def: 'medium', levels: ['low', 'medium', 'high'] },
        ],
      );
      provider.dispose();
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('preserves symlinks and file permissions across sync and restore', { skip: onWindows }, () => {
    const target = path.join(homeDir, 'dotfiles', 'codex-config.toml');
    const original = 'approval_policy = "on-request"\n';
    writeRaw(original, target);
    fs.chmodSync(target, 0o640);
    fs.mkdirSync(files.folder, { recursive: true });
    fs.symlinkSync(target, files.config);

    assert.equal(sync().status, 'ready');
    assert.equal(fs.lstatSync(files.config).isSymbolicLink(), true);
    assert.equal(modeOf(target), 0o640);
    assert.ok(readText(target).includes('http://127.0.0.1:8787/v1'));

    removeCodexConfig({ homeDir });
    assert.equal(fs.lstatSync(files.config).isSymbolicLink(), true);
    assert.equal(readText(target), original);
  });

  it('restores CRLF and no-trailing-newline files byte-for-byte, preserves concurrent edits, and handles empty delete or missing state', () => {
    // CRLF + no trailing newline + existing empty file
    for (const original of [
      'model = "o3"\r\n[tui]\r\ntheme = "dark"\r\n',
      'model = "o3"',
      '',
    ]) {
      writeRaw(original);
      sync({ settings: { enabled: true, defaultModelId: 'gpt-5-codex' } });
      removeCodexConfig({ homeDir });
      assert.equal(readText(), original, JSON.stringify(original));
      fs.rmSync(files.config, { force: true });
    }

    // Concurrent user edit while signed in is preserved and commented root key is restored
    writeRaw('model = "o3"\n');
    sync({ settings: { enabled: true, defaultModelId: 'gpt-5-codex' } });
    const edited = readText().replace(
      `${PROVIDER_BEGIN_MARKER}`,
      `approval_policy = "never"\n\n[tui]\ntheme = "light"\n\n${PROVIDER_BEGIN_MARKER}`,
    );
    writeRaw(edited);
    removeCodexConfig({ homeDir });
    assert.equal(readText(), 'model = "o3"\n\napproval_policy = "never"\n\n[tui]\ntheme = "light"\n');
    fs.rmSync(files.config, { force: true });

    // original === null deletes config.toml and empty ~/.codex
    sync();
    assert.equal(sync({ settings: { enabled: false } }).status, 'disabled');
    assert.equal(fs.existsSync(files.config), false);
    assert.equal(fs.existsSync(files.folder), false);
    assert.equal(fs.existsSync(files.key), false);
    assert.equal(fs.existsSync(files.catalog), false);
    assert.equal(fs.existsSync(files.state), false);

    // Invalid port / missing secret also disables and cleans up
    sync();
    assert.equal(sync({ port: 0 }).status, 'disabled');
    assert.equal(fs.existsSync(files.config), false);
    sync();
    assert.equal(sync({ localSecret: '' }).status, 'disabled');
    assert.equal(fs.existsSync(files.config), false);

    // Keeps ~/.codex when another file is inside
    sync();
    writeRaw('data', path.join(files.folder, 'auth.json'));
    removeCodexConfig({ homeDir });
    assert.deepEqual(fs.readdirSync(files.folder), ['auth.json']);
    fs.rmSync(files.folder, { recursive: true, force: true });

    // original === null keeps file when user added content while signed in
    sync();
    const added = readText().replace(
      `${PROVIDER_BEGIN_MARKER}`,
      `[tui]\ntheme = "nord"\n\n${PROVIDER_BEGIN_MARKER}`,
    );
    writeRaw(added);
    removeCodexConfig({ homeDir });
    assert.equal(readText(), '[tui]\ntheme = "nord"\n');
    fs.rmSync(files.config, { force: true });

    // Missing-state marker strip deletes empty file and cleans restored file
    sync();
    fs.rmSync(files.state);
    removeCodexConfig({ homeDir, env: {} });
    assert.equal(fs.existsSync(files.config), false);

    writeRaw('model = "o3"\nkeep = true\n');
    sync({ settings: { enabled: true, defaultModelId: 'gpt-5-codex' } });
    fs.rmSync(files.state);
    removeCodexConfig({ homeDir, env: {} });
    assert.equal(readText(), 'model = "o3"\nkeep = true\n');

    // Without state or markers, unrelated `# agy-managed-prev:` comment is untouched
    const stray = `${PREV_LINE_PREFIX}model = "o3"\n`;
    writeRaw(stray);
    const noop = removeCodexConfig({ homeDir, env: {} });
    assert.equal(noop.removed, false);
    assert.equal(readText(), stray);
    fs.rmSync(files.config, { force: true });

    // Preserves when active lease is held and preserveIfLeaseHeld is true
    sync();
    acquireSessionLease({ homeDir, windowId: 'win-1', pid: process.pid, port: 8787, ownsProxy: true });
    const skipped = removeCodexConfig({ homeDir, preserveIfLeaseHeld: true });
    assert.equal(skipped.skipped, true);
    assert.equal(fs.existsSync(files.key), true);
    assert.equal(fs.existsSync(files.config), true);
  });

  it('inspects status without leaking secrets, normalizes settings fail-closed, and cleans up via revert and uninstallHook', () => {
    assert.equal(inspectCodexConfig({ homeDir }).status, 'disabled');
    sync({ settings: { enabled: true, defaultModelId: 'gpt-5-codex' } });
    const info = inspectCodexConfig({ homeDir });
    assert.equal(info.status, 'ready');
    assert.equal(info.configured, true);
    assert.equal(info.defaultModelId, 'gpt-5-codex');
    assert.equal(JSON.stringify(info).includes(KEY), false);
    assert.equal(JSON.stringify(info).includes(SECRET), false);

    assert.equal(normalizeCodexSettings(null), null);
    assert.equal(normalizeCodexSettings({}).enabled, false);
    assert.equal(normalizeCodexSettings({ enabled: 'true' }).enabled, false);
    assert.deepEqual(
      normalizeCodexSettings({ enabled: true, defaultModelId: ' gpt-5-codex ', reasoningEffort: 'XHIGH' }),
      { enabled: true, defaultModelId: 'gpt-5-codex', reasoningEffort: 'xhigh' },
    );
    assert.equal(
      normalizeCodexSettings({ enabled: true, reasoningEffort: 'invalid' }).reasoningEffort,
      null,
    );

    const silent = { info() {}, warn() {} };
    applyGatewayConfig({ homeDir, port: 8787, localSecret: SECRET, allowedModels: [] });
    sync();
    revertGatewayConfig({ homeDir });
    assert.equal(fs.existsSync(files.key), false);
    assert.equal(fs.existsSync(files.config), false);

    // Still clears gateway manifest when config.toml cannot be read as a file
    applyGatewayConfig({ homeDir, port: 8787, localSecret: SECRET, allowedModels: [] });
    sync();
    fs.rmSync(files.config);
    fs.mkdirSync(files.config);
    const rev = revertGatewayConfig({ homeDir });
    assert.equal(isManagedByExtension({ homeDir }), false);
    assert.ok(rev.codexWarning);
    fs.rmSync(files.config, { recursive: true, force: true });

    // uninstallHook cleans up Codex config when managed by extension
    applyGatewayConfig({ homeDir, port: 8787, localSecret: SECRET, allowedModels: [] });
    sync();
    const un1 = runUninstallHook({ homeDir, logger: silent });
    assert.equal(un1.reverted, true);
    assert.equal(fs.existsSync(files.key), false);
    assert.equal(fs.existsSync(files.config), false);

    // uninstallHook skips Codex removal when standalone Go CLI owns metadata.json
    const paths = getBackupPaths(homeDir);
    writeRaw('{"owner":"go-cli"}', paths.goMetadataPath);
    sync();
    const un2 = runUninstallHook({ homeDir, logger: silent });
    assert.equal(un2.skipped, true);
    assert.equal(fs.existsSync(files.key), true);
    assert.equal(fs.existsSync(files.config), true);
  });
});

describe('Codex at the loopback proxy and gateway problems', () => {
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
      deviceId: 'dev-cdx-1',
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
      pathName = '/v1/responses',
      { method = 'POST', headers = { authorization: `Bearer ${KEY}` }, body } = {},
    ) => {
      const response = await fetch(`http://127.0.0.1:${port}${pathName}`, {
        method,
        headers,
        ...(method === 'POST' ? { body: body ?? '{"model":"gpt-5-codex","input":"hi"}' } : {}),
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

  const rawReq = (port, { method = 'GET', pathName = '/v1/responses', headers = {}, body = null } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: pathName, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Not JSON
          }
          resolve({ status: res.statusCode, text, json, headers: res.headers, raw: Buffer.concat(chunks) });
        });
      });
      req.on('error', reject);
      if (body !== null) req.write(body);
      req.end();
    });

  const refuse = (status, message, headers = {}) => (res) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify({ error: { message } }));
  };

  it('accepts Bearer key, distinguishes codex-vscode vs codex-cli UA, strips auth and accept-encoding', async () => {
    const { port, ask, seen } = await start((res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"id":"resp_1"}');
    });

    const r1 = await ask('/v1/responses', {
      headers: {
        authorization: `Bearer ${KEY}`,
        'user-agent': 'codex_cli_rs/0.50.0',
        'x-agy-client-surface': 'antigravity-ide',
        'accept-encoding': 'gzip, br',
        'x-api-key': 'leak-x-api-key',
        'api-key': 'leak-azure-key',
        'x-goog-api-key': 'leak-goog-key',
        'x-litellm-api-key': 'leak-litellm-key',
        'content-type': 'application/json',
      },
    });
    assert.equal(r1.status, 200);
    assert.equal(seen[0].headers['x-agy-client-surface'], 'codex-cli');
    assert.equal(seen[0].headers['x-api-key'], undefined);
    assert.equal(seen[0].headers['api-key'], undefined);
    assert.equal(seen[0].headers['x-goog-api-key'], undefined);
    assert.equal(seen[0].headers['x-litellm-api-key'], undefined);
    assert.equal(seen[0].headers['accept-encoding'], undefined);
    assert.equal(seen[0].headers.authorization, 'Bearer agy_bt_x.y.z');
    assert.equal(JSON.stringify(seen[0].headers).includes(KEY), false);

    // VS Code UA variants
    for (const ua of ['Codex_VSCode/1.2.0', 'openai-codex-vscode/2.0.0']) {
      const rv = await ask('/v1/responses', {
        headers: {
          authorization: `Bearer ${KEY}`,
          'user-agent': ua,
          'content-type': 'application/json',
        },
      });
      assert.equal(rv.status, 200, ua);
    }
    assert.equal(seen[1].headers['x-agy-client-surface'], 'codex-vscode');
    assert.equal(seen[2].headers['x-agy-client-surface'], 'codex-vscode');

    // GET /v1/models allowed
    const rm = await ask('/v1/models', { method: 'GET' });
    assert.equal(rm.status, 200);

    // Surface survives Connection hop-by-hop header stripping
    const rHop = await rawReq(port, {
      method: 'POST',
      pathName: '/v1/responses',
      headers: {
        authorization: `Bearer ${KEY}`,
        'user-agent': 'codex_cli_rs/0.50.0',
        connection: 'x-agy-client-surface, accept-encoding',
        'accept-encoding': 'gzip',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(rHop.status, 200);
    assert.equal(seen[4].headers['x-agy-client-surface'], 'codex-cli');
    assert.equal(seen[4].headers['accept-encoding'], undefined);
  });

  it('enforces strict route allowlist, rejects x-api-key and X-AGY-Local-Secret, and returns 426 on WebSocket upgrade', async () => {
    const { port, ask, seen } = await start(refuse(200, 'reached'));
    const blocked = [
      ['/healthz', { method: 'GET' }],
      ['/_agy_connect/health', { method: 'GET' }],
      ['/v1/messages', {}],
      ['/v1/chat/completions', {}],
      ['/v1/responses', { method: 'GET' }],
      ['/v1/responses', { method: 'DELETE' }],
      ['/v1/responses/resp_123', {}],
      ['/v1/responses/', {}],
      ['/v1/models', { method: 'POST' }],
      ['/_agy_connect/usage', { method: 'GET' }],
      ['/_agy_connect/topup', {}],
      ['/agy-otel/v1/logs', {}],
      ['/v1/responses', { headers: { 'x-api-key': KEY } }],
      ['/v1/responses', { headers: { authorization: `Bearer ${SECRET}` } }],
      ['/v1/responses', { headers: { authorization: `Bearer ${CLAUDE_KEY}` } }],
      ['/v1/responses', { headers: { authorization: `Bearer ${COPILOT_KEY}` } }],
      ['/v1/responses', { headers: { authorization: `Bearer ${KEY}`, 'x-agy-local-secret': 'wrong' } }],
      ['/v1/responses', { headers: { authorization: `Bearer ${KEY}`, 'x-agy-local-secret': '' } }],
      ['/v1/responses', { headers: { authorization: `Bearer ${KEY}`, origin: 'https://evil.example' } }],
    ];
    for (const [pathName, opts] of blocked) {
      const res = await ask(pathName, opts);
      assert.equal(res.status, 403, `${pathName} ${JSON.stringify(opts)}`);
      assert.ok(res.json && typeof res.json.error === 'string', pathName);
    }

    // WebSocket upgrade with Connection: Upgrade on GET /v1/responses -> 426 JSON
    const ws1 = await rawReq(port, {
      method: 'GET',
      pathName: '/v1/responses',
      headers: {
        authorization: `Bearer ${KEY}`,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });
    assert.equal(ws1.status, 426);
    assert.equal(ws1.headers['cache-control'], 'no-store');
    assert.equal(ws1.json?.error?.code, 'websocket_not_supported');

    // WebSocket upgrade header without Connection: Upgrade on POST /v1/responses -> 426 JSON
    const ws2 = await rawReq(port, {
      method: 'POST',
      pathName: '/v1/responses',
      headers: {
        authorization: `Bearer ${KEY}`,
        upgrade: 'websocket',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(ws2.status, 426);
    assert.equal(ws2.headers['cache-control'], 'no-store');
    assert.equal(ws2.json?.error?.code, 'websocket_not_supported');

    // Codex derived-key WebSocket upgrades to /responses (outside CODEX_ROUTES) -> 403, not 426
    for (const extraHeaders of [{ connection: 'Upgrade' }, {}]) {
      const wsBare = await rawReq(port, {
        method: 'GET',
        pathName: '/responses',
        headers: {
          authorization: `Bearer ${KEY}`,
          upgrade: 'websocket',
          ...extraHeaders,
        },
      });
      assert.equal(wsBare.status, 403, JSON.stringify(extraHeaders));
    }

    // Local secret caller attempting WebSocket upgrade on /v1/responses and /responses -> 426 JSON
    for (const p of ['/v1/responses', '/responses']) {
      const ws3 = await rawReq(port, {
        method: 'GET',
        pathName: p,
        headers: {
          'x-agy-local-secret': SECRET,
          connection: 'Upgrade',
          upgrade: 'websocket',
        },
      });
      assert.equal(ws3.status, 426, p);
      assert.equal(ws3.headers['cache-control'], 'no-store', p);
    }

    // Unauthenticated WebSocket upgrade -> 403
    const wsUnauth = await rawReq(port, {
      method: 'GET',
      pathName: '/v1/responses',
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
      },
    });
    assert.equal(wsUnauth.status, 403);

    assert.equal(seen.length, 0);
  });

  it('attributes cwd without leaking VS Code workspace headers and maps X-Client-Session-Id', async () => {
    const projectDir = path.join(homeDir, 'checkout-svc');
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, '.git', 'config'),
      '[remote "origin"]\n\turl = git@github.com:acme/checkout.git\n',
    );
    fs.writeFileSync(path.join(projectDir, '.agy-project'), 'project: checkout-api\nteam: team-checkout\n');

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
    const r = await ask('/v1/responses', {
      headers: {
        authorization: `Bearer ${KEY}.${encodedCwd}`,
        'x-client-session-id': 'cdx-sess-42',
        'content-type': 'application/json',
      },
    });
    assert.equal(r.status, 200);
    assert.equal(seen[0].headers['x-agy-repo'], 'acme/checkout');
    assert.equal(seen[0].headers['x-agy-project'], 'checkout-api');
    assert.equal(seen[0].headers['x-agy-team-id'], 'team-checkout');
    assert.equal(seen[0].headers['x-agy-conversation-id'], 'cdx-sess-42');
    assert.equal(seen[0].headers['x-agy-client-surface'], 'codex-cli');
  });

  it('maps final refusals to OpenAI 402/400 JSON and passes through 401, retryable 429/5xx, SSE, gzip, and >64 KiB', async () => {
    const prob = describeProblem({
      statusCode: 403,
      body: JSON.stringify({ error: { message: 'CODEX_DISABLED: off' } }),
    });
    assert.equal(prob.isFinal, true);
    assert.equal(prob.listChanged, true);
    assert.equal(prob.text, TEXT.codexOff);

    const budgetMsg = 'You have used your $25.00 budget for today.';
    const sBudget = await start(
      refuse(429, budgetMsg, {
        'x-agy-block-category': 'budget',
        'x-agy-error-code': 'BUDGET_EXCEEDED',
      }),
    );
    const rBudget = await sBudget.ask();
    assert.equal(rBudget.status, 402);
    assert.deepEqual(rBudget.json, {
      error: {
        message: `${budgetMsg} You can ask for more in the AI Enterprise Gateway panel.`,
        type: 'rate_limit_error',
        code: 'BUDGET_EXCEEDED',
      },
    });
    assert.equal(sBudget.alerts[0].clientSurface, 'codex-cli');

    const sOff = await start(refuse(403, 'CODEX_DISABLED: off'));
    const rOff = await sOff.ask();
    assert.equal(rOff.status, 400);
    assert.deepEqual(rOff.json, {
      error: {
        message: 'Your admin has turned off Codex for company models.',
        type: 'invalid_request_error',
        code: 'CODEX_DISABLED',
      },
    });

    // Lowercase header code is uppercased; fallback codes stay lowercase (matching Go).
    const sLower = await start(refuse(403, 'denied', { 'x-agy-error-code': 'codex_disabled' }));
    assert.equal((await sLower.ask()).json.error.code, 'CODEX_DISABLED');
    const sBudgetNoCode = await start(refuse(429, budgetMsg, { 'x-agy-block-category': 'budget' }));
    const rBudgetNoCode = await sBudgetNoCode.ask();
    assert.equal(rBudgetNoCode.status, 402);
    assert.equal(rBudgetNoCode.json.error.code, 'budget_exceeded');
    const sCat = await start(refuse(403, 'Not allowed', { 'x-agy-block-category': 'model_policy' }));
    assert.equal((await sCat.ask()).json.error.code, 'model_policy');
    const sPolicy = await start(refuse(403, 'Not allowed'));
    assert.equal((await sPolicy.ask()).json.error.code, 'policy');

    // Shared refusal wording uses Codex toolLabel
    for (const [status, msg, hdrs, wantSub] of [
      [403, 'NON_ANTIGRAVITY_CLIENT_BLOCKED: no', {}, 'Ask your admin about Codex.'],
      [400, 'TOOL_SCHEMA_LIMIT_EXCEEDED: too many', {}, 'Codex has more tools switched on'],
      [403, 'TOOL_BLOCKED: shell', { 'x-agy-block-category': 'tool_policy' }, 'tool that Codex wants to use'],
    ]) {
      const s = await start(refuse(status, msg, hdrs));
      const r = await s.ask();
      assert.equal(r.status, 400, msg);
      assert.ok(r.json.error.message.includes(wantSub), r.json.error.message);
      assert.equal(r.json.error.message.includes('Copilot'), false);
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
    const gz = zlib.gzipSync(Buffer.from('{"error":{"message":"CODEX_DISABLED"}}'));
    const sGz = await start((res) => {
      res.writeHead(403, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(gz);
    });
    const rGz = await rawReq(sGz.port, {
      method: 'POST',
      pathName: '/v1/responses',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(rGz.status, 403);
    assert.deepEqual(rGz.raw, gz);

    // >64 KiB 400 streams unchanged
    const big = `{"error":{"message":"Bad field."}}${' '.repeat(70_000)}`;
    const sBig = await start((res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(big);
    });
    const rBig = await sBig.ask();
    assert.equal(rBig.status, 400);
    assert.equal(rBig.text.length, big.length);

    // SSE 400 error streams unchanged
    const sseErr = 'event: error\ndata: {"error":{"message":"CODEX_DISABLED: off"}}\n\n';
    const sSse = await start((res) => {
      res.writeHead(400, { 'content-type': 'text/event-stream' });
      res.end(sseErr);
    });
    const rSse = await sSse.ask();
    assert.equal(rSse.status, 400);
    assert.equal(rSse.text, sseErr);
  });

  it('injects once-per-conversation downgrade notice strictly before first non-empty non-blocked response.output_text.delta', async () => {
    let scenario = 'text';
    const dgHeaders = {
      'x-agy-budget-action': 'DOWNGRADE',
      'x-agy-requested-model': 'gpt-5-codex',
      'x-agy-served-model': 'gemini-4-hydrogen',
    };
    const { ask } = await start((res) => {
      if (scenario === 'same_model') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'x-agy-budget-action': 'DOWNGRADE',
          'x-agy-requested-model': 'gemini-4-hydrogen',
          'x-agy-served-model': 'gemini-4-hydrogen',
        });
        res.end(
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Same"}\n\n',
        );
        return;
      }
      if (scenario === 'tool_only') {
        res.writeHead(200, { 'content-type': 'text/event-stream', ...dgHeaders });
        res.write(
          'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","delta":"{\\"cmd\\":\\"ls\\"}"}\n\n',
        );
        res.end(
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_tc"}}\n\n',
        );
        return;
      }
      if (scenario === 'empty_and_reasoning') {
        res.writeHead(200, { 'content-type': 'text/event-stream', ...dgHeaders });
        res.write(
          'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Thinking"}\n\n',
        );
        res.write(
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":""}\n\n',
        );
        res.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
        return;
      }
      if (scenario === 'blocked') {
        res.writeHead(200, { 'content-type': 'text/event-stream', ...dgHeaders });
        res.end(
          'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"MODEL_ARMOR_RESPONSE_BLOCKED","message":"blocked"}}}\n\n',
        );
        return;
      }
      if (scenario === 'normal') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Plain"}\n\n',
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', ...dgHeaders });
      res.write(
        'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Plan"}\n\n',
      );
      res.write(
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"Hello Codex"}\n\n',
      );
      res.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
    });

    const call = (sessionId) =>
      ask('/v1/responses', {
        headers: {
          authorization: `Bearer ${KEY}`,
          'content-type': 'application/json',
          ...(sessionId ? { 'x-client-session-id': sessionId } : {}),
        },
        body: '{}',
      });

    const expectedNotice = 'Your budget is nearly used up, so Gemini 4 Hydrogen answers.\\n\\n';

    // First downgraded text turn injects after reasoning and strictly before "Hello Codex"
    const s1 = (await call('sess-1')).text;
    const reasonIdx = s1.indexOf('"Plan"');
    const noticeIdx = s1.indexOf(expectedNotice);
    const realIdx = s1.indexOf('"Hello Codex"');
    assert.ok(reasonIdx >= 0 && noticeIdx > reasonIdx && realIdx > noticeIdx, s1);
    assert.ok(s1.includes('"type":"response.output_text.delta"'));
    assert.ok(s1.includes('"item_id":"msg_1"'));

    // Second turn in same conversation does not repeat notice
    const s2 = (await call('sess-1')).text;
    assert.equal(s2.includes('Your budget is nearly used up'), false);

    // Without session ID -> never inject
    const sNoId = (await call()).text;
    assert.equal(sNoId.includes('Your budget is nearly used up'), false);

    // Same requested and served model -> never inject
    scenario = 'same_model';
    assert.equal((await call('sess-same')).text.includes('Your budget is nearly used up'), false);

    // Tool-call-only stream -> never inject and does not consume conversation slot
    scenario = 'tool_only';
    assert.equal((await call('sess-tc')).text.includes('Your budget is nearly used up'), false);
    scenario = 'text';
    assert.ok((await call('sess-tc')).text.includes(expectedNotice));

    // Empty delta / reasoning only -> never inject and does not consume slot
    scenario = 'empty_and_reasoning';
    assert.equal((await call('sess-empty')).text.includes('Your budget is nearly used up'), false);
    scenario = 'text';
    assert.ok((await call('sess-empty')).text.includes(expectedNotice));

    // Blocked stream -> never inject
    scenario = 'blocked';
    const sb = (await call('sess-blocked')).text;
    assert.ok(sb.includes('MODEL_ARMOR_RESPONSE_BLOCKED'));
    assert.equal(sb.includes('Your budget is nearly used up'), false);

    // Non-downgraded SSE stream passes through unchanged
    scenario = 'normal';
    assert.equal(
      (await call('sess-normal')).text,
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Plain"}\n\n',
    );
  });

  it('forwards codexSettings on token refresh and usageTracker refresh', async () => {
    const received = [];
    const { proxy } = await start(
      (res, req) => {
        if (req.url === '/api/v1/broker/token') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              accessToken: 'agy_bt_new.tok.sig',
              expiresIn: 600,
              codexSettings: {
                enabled: true,
                defaultModelId: 'gpt-5-codex',
                reasoningEffort: 'high',
              },
            }),
          );
          return;
        }
        if (req.url.startsWith('/api/v1/broker/me/usage')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              codexSettings: {
                enabled: true,
                defaultModelId: 'gpt-5-codex-mini',
                reasoningEffort: 'medium',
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
        onCodexSettings: (settings) => received.push(settings),
      },
    );

    await proxy.getValidAccessToken();
    assert.equal(received.length, 1);
    assert.equal(received[0].defaultModelId, 'gpt-5-codex');
    assert.equal(received[0].reasoningEffort, 'high');

    const snap = await proxy.usageTracker.refreshCloud({ force: true });
    assert.deepEqual(snap.cloud.codexSettings, {
      enabled: true,
      defaultModelId: 'gpt-5-codex-mini',
      reasoningEffort: 'medium',
    });
  });
});

describe('Codex in brand, usage webview, and handleOpenCodex', () => {
  const render = (codex) =>
    renderUsageWebviewHtml(
      { cloud: null, localSession: null },
      { state: { connected: true, port: 8787, codex } },
    );

  it('exports the OpenAI SVG mark and renders Connection tab Codex card states', () => {
    const svg = renderOpenAiIconSvg(16);
    assert.ok(svg.includes('viewBox="0 0 24 24"'));
    assert.ok(svg.includes('class="openai-svg"'));
    assert.ok(svg.includes(OPENAI_ICON_PATH));

    const readyHtml = render({
      enabled: true,
      status: 'ready',
      defaultModelId: 'gpt-5-codex',
    });
    assert.match(readyHtml, /aria-label="Codex"/);
    assert.ok(readyHtml.includes('Ready'));
    assert.ok(readyHtml.includes('gpt-5-codex'));
    assert.ok(readyHtml.includes('data-action="open-codex"'));
    assert.ok(readyHtml.includes('class="openai-svg"'));

    const conflictHtml = render({
      enabled: true,
      status: 'skipped_conflict',
      path: '/home/dev/.codex/config.toml',
    });
    assert.match(conflictHtml, /aria-label="Codex"/);
    assert.ok(conflictHtml.includes('Config skipped'));
    assert.ok(conflictHtml.includes('[model_providers.company_gateway]'));
    assert.equal(conflictHtml.includes('data-action="open-codex"'), false);

    // Escapes HTML in dynamic fields
    const xssHtml = render({
      enabled: true,
      status: 'ready',
      defaultModelId: '<script>alert(1)</script>',
    });
    assert.equal(xssHtml.includes('<script>alert(1)</script>'), false);
    assert.ok(xssHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

    assert.equal(render(null).includes('aria-label="Codex"'), false);
    assert.equal(render({ enabled: false, status: 'disabled' }).includes('aria-label="Codex"'), false);
  });

  it('handleOpenCodex focuses openai.chatgpt when installed and never calls sendText on an existing Codex terminal', async () => {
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
            deviceId: 'dev-cdx-term',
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
      name: 'Codex',
      show: () => existingCalls.push('show'),
      sendText: (text) => existingCalls.push(`send:${text}`),
    };
    const createdTerminals = [];
    let hasOpenAiExt = true;
    const executed = [];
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
      extensions: {
        getExtension: (id) => (id === 'openai.chatgpt' && hasOpenAiExt ? { id } : null),
      },
      commands: {
        registerCommand: () => ({ dispose() {} }),
        executeCommand: async (cmd) => {
          executed.push(cmd);
        },
      },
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

      // Focuses openai.chatgpt when installed without touching terminals
      await ext.handleOpenCodex(mockContext);
      assert.ok(executed.length >= 1);
      assert.deepEqual(existingCalls, []);
      assert.equal(createdTerminals.length, 0);

      // Reuses existing Codex terminal without calling sendText
      hasOpenAiExt = false;
      await ext.handleOpenCodex(mockContext);
      assert.deepEqual(existingCalls, ['show']);
      assert.equal(createdTerminals.length, 0);

      // Creates new Codex terminal and runs codex
      windowStub.terminals = [{ name: 'bash' }];
      await ext.handleOpenCodex(mockContext);
      assert.equal(createdTerminals.length, 1);
      assert.equal(createdTerminals[0].name, 'Codex');
      assert.deepEqual(createdTerminals[0].calls, ['show', 'send:codex']);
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
