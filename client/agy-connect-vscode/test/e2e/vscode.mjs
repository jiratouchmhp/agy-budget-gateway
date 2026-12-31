// Runs real VS Code in a throw-away home folder and drives it like a user would.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(check, ms, interval = 150) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= end) return null;
    await sleep(interval);
  }
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

/** Starts a private X server on Linux. Other systems use the desktop they have. */
export async function startDisplay() {
  if (process.platform !== 'linux') return null;
  const xvfb = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1600x1000x24', '-nolisten', 'tcp'], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
  });
  const number = await new Promise((resolve) => {
    xvfb.once('error', () => resolve(null));
    xvfb.once('exit', () => resolve(null));
    xvfb.stdio[3].once('data', (data) => resolve(String(data).trim()));
  });
  if (number) return { display: `:${number}`, stop: () => xvfb.kill() };
  if (process.env.DISPLAY) return { display: process.env.DISPLAY, stop: () => {} };
  throw new Error('Install Xvfb or set DISPLAY to run VS Code on Linux.');
}

// Everything we start has the temporary folder in its command line: VS Code through --user-data-dir,
// and the Antigravity server because its binary lives in the temporary home.
async function listProcesses(root) {
  let lines;
  if (isWindows) {
    const script =
      '$ProgressPreference="SilentlyContinue"; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine } | ' +
      'ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }';
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { maxBuffer: 64e6 });
    lines = stdout.split(/\r?\n/);
  } else {
    const { stdout } = await run('ps', ['-axww', '-o', 'pid=,command='], { maxBuffer: 64e6 });
    lines = stdout.split('\n');
  }
  const wanted = isWindows ? root.toLowerCase() : root;
  return lines
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((m) => m && Number(m[1]) !== process.pid && (isWindows ? m[2].toLowerCase() : m[2]).includes(wanted))
    .map((m) => ({ pid: Number(m[1]), command: m[2] }));
}

export async function killAll(root) {
  for (let i = 0; i < 10; i += 1) {
    const left = await listProcesses(root);
    if (!left.length) return;
    for (const { pid } of left) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    await sleep(300);
  }
}

async function connectToPage(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('Could not attach to the VS Code window'));
  });
  let nextId = 0;
  const waiting = new Map();
  socket.onmessage = (message) => {
    const data = JSON.parse(message.data);
    waiting.get(data.id)?.(data);
    waiting.delete(data.id);
  };
  // A window that closes under us must fail the test, not hang it.
  socket.onclose = () => {
    for (const settle of waiting.values()) settle({});
    waiting.clear();
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      if (socket.readyState !== WebSocket.OPEN) return resolve({});
      nextId += 1;
      waiting.set(nextId, resolve);
      socket.send(JSON.stringify({ id: nextId, method, params }));
    });
  const evaluate = async (expression) =>
    (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;

  return {
    evaluate,
    close: () => socket.close(),
    type: (text) => send('Input.insertText', { text }),
    async pressEnter() {
      const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
      await send('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    },
    async screenshot(file) {
      const reply = await send('Page.captureScreenshot', { format: 'png' });
      if (reply.result?.data) fs.writeFileSync(file, Buffer.from(reply.result.data, 'base64'));
    },
    /** Clicks the first visible element whose text matches. Returns its text, or null. */
    async click(selector, pattern) {
      const found = await evaluate(`(() => {
        const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
          .find((e) => ${pattern}.test(e.textContent.trim()) && e.getClientRects().length);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: el.textContent.trim() };
      })()`);
      if (!found) return null;
      const { x, y } = found;
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      return found.text;
    },
  };
}

// The user's own settings before any sign-in. They must survive.
const USER_CONFIG = { plugins: { mine: { enabled: true } }, theme: 'dark' };

/** One throw-away user: home folder, VS Code profile, extensions and workspaces. */
export class Sandbox {
  constructor({ root, name, tools, backend, display, proxyPort, restoreWindows = 'none', withCopilot = false }) {
    this.root = root;
    this.dir = path.join(root, name);
    this.home = path.join(this.dir, 'home');
    this.tools = tools;
    this.backend = backend;
    this.display = display;
    this.proxyPort = proxyPort;
    this.restoreWindows = restoreWindows;
    this.withCopilot = withCopilot;
    this.logFile = path.join(this.dir, 'probe.jsonl');
    this.controlDir = path.join(this.dir, 'control');
    this.configFile = path.join(this.home, '.gemini', 'config', 'config.json');
    this.nextCommand = 0;
  }

  folder(win) {
    return path.join(this.dir, win);
  }

  get profileArgs() {
    return ['--user-data-dir', path.join(this.dir, 'user'), '--extensions-dir', path.join(this.dir, 'ext')];
  }

  get env() {
    const temp = path.join(this.dir, 'tmp');
    const env = {
      HOME: this.home,
      NODE_EXTRA_CA_CERTS: this.backend.caFile,
      AGY_CORP_CA_BUNDLE: this.backend.caFile,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      AGY_E2E_PROBE_LOG: this.logFile,
      AGY_E2E_CONTROL_DIR: this.controlDir,
    };
    if (isWindows) {
      const keep = 'SystemRoot SystemDrive windir ComSpec Path PATHEXT ProgramData ProgramFiles ProgramW6432 USERNAME USERDOMAIN NUMBER_OF_PROCESSORS PROCESSOR_ARCHITECTURE OS';
      for (const name of keep.split(' ')) if (process.env[name]) env[name] = process.env[name];
      const { root } = path.parse(this.home);
      Object.assign(env, {
        USERPROFILE: this.home,
        HOMEDRIVE: root.slice(0, 2),
        HOMEPATH: this.home.slice(2),
        APPDATA: path.join(this.home, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(this.home, 'AppData', 'Local'),
        TEMP: temp,
        TMP: temp,
      });
    } else {
      Object.assign(env, { PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', USER: process.env.USER || 'e2e', SHELL: '/bin/sh', TMPDIR: temp });
      if (this.display) env.DISPLAY = this.display;
    }
    return env;
  }

  async create({ vsix }) {
    const dirs = ['home/.gemini/bin', 'home/.gemini/config', 'user/User', 'ext', 'control', 'tmp', 'ws1', 'ws2'];
    if (isWindows) dirs.push('home/AppData/Roaming', 'home/AppData/Local');
    for (const dir of dirs) fs.mkdirSync(path.join(this.dir, dir), { recursive: true });
    const agy = path.join(this.home, '.gemini', 'bin', isWindows ? 'agy.exe' : 'agy');
    fs.copyFileSync(this.tools.agy, agy);
    fs.chmodSync(agy, 0o755);
    fs.writeFileSync(this.configFile, `${JSON.stringify(USER_CONFIG, null, 2)}\n`);
    fs.writeFileSync(
      path.join(this.dir, 'user', 'User', 'settings.json'),
      JSON.stringify({
        'antigravity.releaseBaseUrl': 'http://127.0.0.1:9', // nothing listens here, so the pinned binary stays
        'antigravity.enableTelemetry': false,
        'agyConnect.defaultBrokerUrl': `${this.backend.url}/api/v1/broker`,
        'agyConnect.trustedBrokerHosts': ['127.0.0.1'],
        'agyConnect.autoUpdate': 'off',
        ...(this.proxyPort === 8787 ? {} : { 'agyConnect.localPort': this.proxyPort }),
        'chat.disableAIFeatures': !this.withCopilot,
        'extensions.autoCheckUpdates': false,
        'extensions.autoUpdate': false,
        'extensions.ignoreRecommendations': true,
        'files.hotExit': 'off',
        'security.workspace.trust.enabled': false,
        'telemetry.telemetryLevel': 'off',
        'update.mode': 'none',
        'window.confirmBeforeClose': 'never',
        'window.dialogStyle': 'custom',
        'window.restoreWindows': this.restoreWindows,
        'window.titleBarStyle': 'custom',
        'workbench.enableExperiments': false,
        'workbench.secondarySideBar.defaultVisibility': 'hidden',
        'workbench.startupEditor': 'none',
        'workbench.tips.enabled': false,
      }),
    );
    if (isMac) await this.createKeychain();
    fs.cpSync(path.join(here, 'probe'), path.join(this.dir, 'ext', 'local.e2e-probe-0.0.1'), { recursive: true });
    await this.install(this.tools.antigravityVsix);
    await this.install(vsix);
  }

  // VS Code encrypts saved sign-ins with a key from the user's keychain. macOS looks for it under HOME,
  // so the temporary home needs its own, already unlocked. Do not call it "login": macOS ties that name
  // to the password of the account and then refuses ours.
  async createKeychain() {
    const file = path.join(this.home, 'Library', 'Keychains', 'e2e.keychain-db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(path.join(this.home, 'Library', 'Preferences'), { recursive: true });
    const real = (await run('security', ['default-keychain', '-d', 'user'])).stdout.trim().replaceAll('"', '');
    const options = { env: this.env };
    await run('security', ['create-keychain', '-p', 'e2e', file], options);
    await run('security', ['list-keychains', '-d', 'user', '-s', file], options);
    await run('security', ['default-keychain', '-d', 'user', '-s', file], options);
    await run('security', ['unlock-keychain', '-p', 'e2e', file], options);
    await run('security', ['set-keychain-settings', file], options);
    const now = (await run('security', ['default-keychain', '-d', 'user'])).stdout.trim().replaceAll('"', '');
    if (now !== real) {
      await run('security', ['default-keychain', '-d', 'user', '-s', real]);
      throw new Error('macOS did not keep the test keychain apart from your own. Your default keychain was put back.');
    }
  }

  async install(vsix) {
    await run(this.tools.exe, [this.tools.cli, ...this.profileArgs, '--install-extension', vsix, '--force'], {
      env: { ...this.env, ELECTRON_RUN_AS_NODE: '1' },
      cwd: this.dir,
      timeout: 180_000,
    });
  }

  installedVersion() {
    const list = JSON.parse(fs.readFileSync(path.join(this.dir, 'ext', 'extensions.json'), 'utf8'));
    return list.find((e) => e.identifier.id === 'antigravity-gateway.agy-connect').version;
  }

  spawnCode(args) {
    const out = fs.openSync(path.join(this.dir, 'vscode.log'), 'a');
    const all = [
      ...this.profileArgs,
      '--disable-gpu',
      '--disable-backgrounding-occluded-windows', // the second window may cover the first
      '--disable-workspace-trust',
      '--disable-crash-reporter',
      '--skip-release-notes',
      '--force-disable-user-env',
    ];
    if (process.platform === 'linux') all.push('--no-sandbox', '--ozone-platform=x11', '--password-store=basic');
    const child = spawn(this.tools.exe, [...all, ...args], { env: this.env, cwd: this.dir, detached: !isWindows, stdio: ['ignore', out, out] });
    fs.closeSync(out);
    child.once('error', (err) => fs.appendFileSync(path.join(this.dir, 'vscode.log'), `${err}\n`));
    return child;
  }

  async start(folders = [this.folder('ws1')]) {
    this.debugPort = await freePort();
    this.main = this.spawnCode([`--remote-debugging-port=${this.debugPort}`, ...folders]);
  }

  /** Runs a program in the first workspace, as this user, and waits for its end. */
  async runTool(exe, args, timeout) {
    const options = { env: { ...this.env, TERM: 'dumb' }, cwd: this.folder('ws1'), timeout, maxBuffer: 16 * 1024 * 1024 };
    const { stdout, stderr, code = 0 } = await run(exe, args, options).catch((err) => err);
    return { code, out: `${stdout}${stderr}` };
  }

  openWindow(folder) {
    this.spawnCode(['--new-window', folder]);
  }

  /** Closes VS Code the way a user does, so extensions get to clean up. */
  async quit(win = 'ws1') {
    const { main } = this;
    this.send(win, 'workbench.action.quit');
    const closed = await until(() => main.exitCode !== null || main.signalCode !== null, 30_000);
    const gone = closed && (await until(async () => !(await listProcesses(this.dir)).length, 20_000, 400));
    if (!gone) {
      await killAll(this.dir);
      throw new Error('VS Code did not quit within 30 seconds');
    }
  }

  async dispose() {
    await killAll(this.dir);
    try {
      fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch {
      // Windows can hold a file for a while. The whole temporary folder is removed at the end anyway.
    }
  }

  // ---- probe -----------------------------------------------------------------------------------

  entries() {
    try {
      return fs
        .readFileSync(this.logFile, 'utf8')
        .split('\n')
        .slice(0, -1)
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  }

  /** Last known state of a window: { pid, server, port, models, config, connect }. */
  state(win) {
    const last = this.entries().findLast((e) => e.win === win && e.state);
    return last ? { t: last.t, pid: last.pid, ...last.state } : null;
  }

  send(win, command, args = []) {
    this.nextCommand += 1;
    const id = this.nextCommand;
    const temp = path.join(this.controlDir, `.${id}.tmp`);
    fs.writeFileSync(temp, JSON.stringify({ id, command, args }));
    fs.renameSync(temp, path.join(this.controlDir, `${win}.json`));
    return id;
  }

  async command(win, command, args = [], ms = 30_000) {
    const id = this.send(win, command, args);
    const done = await until(() => this.entries().find((e) => e.done === id), ms);
    if (!done) throw new Error(`${command} did not finish in ${win}`);
    if (done.error) throw new Error(`${command} failed in ${win}: ${done.error}`);
    return done.result;
  }

  // ---- user interface --------------------------------------------------------------------------

  async targets() {
    try {
      return await (await fetch(`http://127.0.0.1:${this.debugPort}/json`)).json();
    } catch {
      return [];
    }
  }

  async withWindow(win, use) {
    const target = await until(async () => (await this.targets()).find((t) => t.type === 'page' && t.title.includes(win)), 30_000);
    if (!target) throw new Error(`No VS Code window for ${win}`);
    const page = await connectToPage(target);
    try {
      return await use(page);
    } finally {
      page.close();
    }
  }

  /** All text the extension's own webviews show right now. */
  async webviewText() {
    const texts = [];
    for (const target of (await this.targets()).filter((t) => t.type === 'iframe' && t.url.startsWith('vscode-webview:'))) {
      const page = await connectToPage(target).catch(() => null);
      if (!page) continue;
      // The page VS Code loads holds the extension's page in an inner frame.
      texts.push(await page.evaluate(`[...document.querySelectorAll('iframe')].map((f) => f.contentDocument?.body?.innerText || '').join('\\n')`));
      page.close();
    }
    return texts.filter(Boolean).join('\n');
  }

  /** Signs in through the extension's own prompts: paste a code, then confirm. */
  async signIn(win = 'ws1') {
    await this.withWindow(win, async (page) => {
      this.send(win, 'agyConnect.connectWithCode');
      const input = await until(
        () => page.evaluate(`(() => { const w = document.querySelector('.quick-input-widget'); return !!w && w.style.display !== 'none' && /Link or Code/.test(w.innerText); })()`),
        20_000,
      );
      if (!input) throw new Error('The sign-in prompt did not open');
      await sleep(300);
      await page.type('boot_e2e_code_123456');
      await sleep(200);
      await page.pressEnter();
      if (!(await until(() => page.click('.monaco-dialog-box .monaco-button', '/^Connect$/'), 20_000))) {
        throw new Error('The sign-in confirmation did not open');
      }
    });
  }

  configHasOnlyUserSettings() {
    try {
      const cfg = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
      return !cfg.gateway && !cfg.models && cfg.theme === USER_CONFIG.theme && cfg.plugins?.mine?.enabled === true;
    } catch {
      return false;
    }
  }

  /** Copies logs and screenshots out before the sandbox is removed. */
  async collect(outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    for (const target of (await this.targets()).filter((t) => t.type === 'page')) {
      const win = ['ws1', 'ws2'].find((w) => target.title.includes(w));
      if (win) await this.withWindow(win, (page) => page.screenshot(path.join(outDir, `${win}.png`))).catch(() => {});
    }
    for (const file of [this.logFile, path.join(this.dir, 'vscode.log')]) {
      if (fs.existsSync(file)) fs.copyFileSync(file, path.join(outDir, path.basename(file)));
    }
    const logs = path.join(this.dir, 'user', 'logs');
    if (!fs.existsSync(logs)) return;
    for (const file of fs.readdirSync(logs, { recursive: true }).filter((f) => /antigravity[^/\\]*\.log$|exthost\.log$/i.test(f))) {
      fs.copyFileSync(path.join(logs, file), path.join(outDir, file.replaceAll(/[/\\]/g, '_')));
    }
  }
}
