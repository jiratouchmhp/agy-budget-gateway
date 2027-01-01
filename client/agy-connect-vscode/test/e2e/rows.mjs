// One entry per situation. Each try gets its own sandbox unless the row says otherwise.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { getCopilotCli } from './downloads.mjs';
import { sleep, until } from './vscode.mjs';

// Hosted CI machines are a lot slower than a laptop.
const SLOW = process.env.CI ? 3 : 1;
const START_MS = 60_000 * SLOW;
const QUIET_MS = 12_000 * SLOW; // no change for this long means nothing more is coming

const describe = (s) =>
  s ? `Antigravity's server: ${s.server || 'not running'}, config.json: ${s.config.mode}` : 'the window never reported';

function check(ok, message) {
  if (!ok) throw new Error(message);
}

/** Waits until the window's Antigravity server runs in the wanted mode and stays there. */
async function expectServer(sb, win, wanted, { notPid } = {}) {
  const began = Date.now();
  const current = () => {
    const s = sb.state(win);
    return s && s.pid !== notPid ? s : null;
  };
  const reached = await until(() => {
    const s = current();
    if (s?.server === wanted) return 'yes';
    const lastChange = Math.max(began, s?.t || 0);
    return s?.server && !s.server.startsWith('error') && Date.now() - lastChange > QUIET_MS ? 'no' : null;
  }, START_MS);
  check(reached === 'yes', `${win} should be on ${wanted}. ${describe(current())}`);
  const { port } = current();
  await sleep(2500);
  const after = current();
  check(after.server === wanted && after.port === port, `${win} did not stay on ${wanted}. ${describe(after)}`);
  return after;
}

/** The server must list gateway models, and a request it sends must arrive at the mock gateway. */
async function expectGateway(sb, win, options) {
  const state = await expectServer(sb, win, 'gateway', options);
  await expectRequestWorks(sb, win);
  return state;
}

async function expectRequestWorks(sb, win) {
  const t = Date.now();
  const answer = await sb.command(win, 'e2e.ask', [], 60_000);
  check(answer.status === 200 && /pong from gateway/.test(answer.body), `A request from ${win} failed: ${answer.error || `HTTP ${answer.status} ${answer.body}`}`);
  check(sb.backend.since(t).some((r) => r.generate), `A request from ${win} never reached the gateway`);
}

async function signedIn(ctx, options) {
  const sb = await ctx.newSandbox(options);
  options?.prepare?.(sb);
  await sb.start();
  await expectServer(sb, 'ws1', 'native');
  if (options?.withCopilot) await closeWelcome(sb);
  await sb.signIn();
  // Only the file is checked here, so rows about later starts also run on versions that fail at sign-in.
  check(await until(() => sb.state('ws1')?.config.mode === 'gateway', 30_000 * SLOW), 'Sign-in did not write the gateway settings');
  await settle(sb, 'ws1');
  return sb;
}

/** Waits for a restart that may follow a sign-in to finish. */
async function settle(sb, win) {
  await until(() => Date.now() - (sb.state(win)?.t || Date.now()) > 5000, START_MS);
}

const panelIsOpen = async (sb) => (await sb.targets()).some((t) => /^http:\/\/127\.0\.0\.1:\d+\/\?extensionView=/.test(t.url));

async function setPanel(sb, open) {
  await sb.command('ws1', open ? 'antigravity.panel.focus' : 'workbench.view.explorer');
  check(await until(async () => (await panelIsOpen(sb)) === open, 20_000 * SLOW), `The Antigravity panel did not ${open ? 'open' : 'close'}`);
}

async function reload(sb) {
  const { pid } = sb.state('ws1');
  sb.send('ws1', 'workbench.action.reloadWindow');
  return pid;
}

/** Repeats an action in one signed-in sandbox and keeps going after a failure, to count how often it works. */
async function repeatIn(ctx, sb, action) {
  for (let i = 0; i < ctx.repeat; i += 1) await ctx.attempt(() => action(sb));
}

const reloadRow = (open) => async (ctx) => {
  const sb = await signedIn(ctx);
  await setPanel(sb, open);
  await repeatIn(ctx, sb, async () => {
    const notPid = await reload(sb);
    await expectGateway(sb, 'ws1', { notPid });
    check((await panelIsOpen(sb)) === open, `The Antigravity panel should still be ${open ? 'open' : 'closed'} after the reload`);
  });
};

const reopenRow = (open) => async (ctx) => {
  const sb = await signedIn(ctx);
  await setPanel(sb, open);
  await repeatIn(ctx, sb, async () => {
    const notPid = sb.state('ws1').pid;
    await sb.quit();
    const restored = sb.configHasOnlyUserSettings();
    await sb.start();
    await expectGateway(sb, 'ws1', { notPid });
    check(restored, "Quitting VS Code did not put the user's own config.json back");
  });
};

const statusBar = (sb, win) =>
  sb.withWindow(win, (page) =>
    page.evaluate(`[...document.querySelectorAll('.statusbar-item')].map((e) => e.innerText.trim()).filter(Boolean).join(' | ')`),
  );

/** Uses whichever offer the window shows: the pop-up button or the status bar item. */
async function acceptRestart(sb, win) {
  return until(
    () =>
      sb.withWindow(
        win,
        async (page) =>
          (await page.click('.notifications-toasts .monaco-button', '/^(Restart|Reload)/')) ||
          (await page.click('.statusbar-item a, .statusbar-item', '/Restart to load/')),
      ),
    QUIET_MS,
    500,
  );
}

async function twoWindows(ctx, options) {
  const sb = await signedIn(ctx, options);
  await reopenIfNative(sb);
  sb.openWindow(sb.folder('ws2'));
  await expectGateway(sb, 'ws2');
  return sb;
}

// Rows about later behaviour should not fail just because sign-in needed a manual reopen.
async function reopenIfNative(sb) {
  if (sb.state('ws1').server === 'gateway') return;
  const notPid = sb.state('ws1').pid;
  await sb.quit();
  await sb.start();
  await expectServer(sb, 'ws1', 'gateway', { notPid });
}

function proxyOwner(sb) {
  const dir = path.join(sb.home, '.config', 'antigravity', 'vscode-leases');
  const leases = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
  const owner = leases.find((l) => l.ownsProxy);
  return ['ws1', 'ws2'].find((win) => owner && sb.state(win).pid === owner.pid);
}

async function confirmSignOut(sb) {
  await sb.withWindow('ws1', async (page) => {
    sb.send('ws1', 'agyConnect.revert');
    const clicked = await until(() => page.click('.monaco-dialog-box .monaco-button', '/^Disconnect & Restore$/'), 20_000);
    check(clicked, 'The sign-out confirmation did not open');
  });
}

// ---- GitHub Copilot Chat ------------------------------------------------------------------------

const CHAT = '.interactive-session';
const chatText = (sb) => sb.withWindow('ws1', (page) => page.evaluate(`document.querySelector('${CHAT}')?.innerText || ''`));
const copilotCalls = (sb, t) => sb.backend.since(t).filter((r) => r.chat && r.tools > 0);

/** A new VS Code first asks to sign in to GitHub. Our models do not need that. */
async function closeWelcome(sb) {
  const WELCOME = '.onboarding-a-overlay.visible';
  const closed = await sb.withWindow('ws1', async (page) => {
    await until(() => page.evaluate(`!!document.querySelector('${WELCOME}')`), 10_000 * SLOW);
    return until(
      async () => {
        await page.click(`${WELCOME} button, ${WELCOME} .monaco-button`, '/^(Continue without Signing In|Get Started)$/');
        await sleep(1000);
        return page.evaluate(`!document.querySelector('${WELCOME}')`);
      },
      20_000 * SLOW,
      500,
    );
  });
  check(closed, "VS Code's welcome dialog did not close");
}

/** Opens Copilot Chat with the button in the message that follows the first sign-in. */
async function openCopilotChat(sb) {
  const button = await until(
    () => sb.withWindow('ws1', (page) => page.click('.notifications-toasts .monaco-button', '/^Open Copilot Chat$/')),
    QUIET_MS * 2,
    500,
  );
  check(button, 'Nothing told the user about the models in Copilot');
  const isOpen = `!!document.querySelector('${CHAT} .interactive-input-part .monaco-editor')`;
  check(await until(() => sb.withWindow('ws1', (page) => page.evaluate(isOpen)), START_MS, 1000), 'Copilot Chat did not open');
}

/** Picks a model in Copilot's own list. */
async function pickCopilotModel(sb, name) {
  let shown = '';
  await sb.command('ws1', 'notifications.clearAll'); // messages cover the model list
  const picked = await until(
    () =>
      sb.withWindow('ws1', async (page) => {
        const current = await page.evaluate(`[...document.querySelectorAll('${CHAT} [aria-label^="Models,"]')].map((e) => e.getAttribute('aria-label')).join()`);
        if (current.includes(name)) return true;
        await page.click(`${CHAT} a[aria-label^="Models,"]`, '/^/');
        await sleep(1000);
        shown = await page.evaluate(`[...document.querySelectorAll('.action-widget')].map((e) => e.innerText).join(' ')`);
        await page.click('.action-widget .chat-model-picker-model', `/${name}/`);
        await sleep(1000);
        return false;
      }),
    START_MS,
    500,
  );
  check(picked, `${name} cannot be picked in Copilot. Shown: ${shown.replaceAll(/\s+/g, ' ').slice(0, 300)}`);
  return shown;
}

async function askCopilot(sb, question) {
  await sb.withWindow('ws1', async (page) => {
    await page.click(`${CHAT} .interactive-input-part .monaco-editor`, '/^/');
    await sleep(300);
    await page.type(question);
    await sleep(300);
    await page.pressEnter();
  });
}

async function expectInChat(sb, pattern, what) {
  let text = '';
  const seen = await until(async () => pattern.test((text = await chatText(sb))), START_MS, 500);
  check(seen, `${what}. Shown: ${text.replaceAll(/\s+/g, ' ').slice(-400)}`);
}

async function expectCopilotModels(sb, wanted, what) {
  let found;
  const same = await until(async () => {
    found = await sb.command('ws1', 'e2e.copilotModels');
    return found.ids.length === wanted;
  }, QUIET_MS * 2, 500);
  check(same, `${what}: Copilot has ${found.ids.length} gateway models, expected ${wanted}`);
  return found;
}

// ---- GitHub Copilot CLI -------------------------------------------------------------------------

// Written by hand, so that a new layout would show up
const OWN_PROVIDERS = '{ "providers": [{"name":"local", "baseUrl":"http://127.0.0.1:9/v1"}],\n  "models": [{"id":"qwen3", "provider":"local"}] }\n';
const providersFile = (sb) => path.join(sb.home, '.copilot', 'providers.json');

async function expectCliModels(sb, wanted, what) {
  let ids = [];
  const same = await until(() => {
    ids = JSON.parse(fs.readFileSync(providersFile(sb), 'utf8')).models.map((m) => m.id);
    return ids.length === wanted;
  }, QUIET_MS * 2, 500);
  check(same, `${what}: the Copilot CLI has ${ids.join(', ')}`);
}

export const ROWS = [
  {
    id: 'copilot-chat',
    title: 'GitHub Copilot Chat uses the gateway models',
    async run(ctx) {
      await ctx.attempt(async () => {
        const sb = await signedIn(ctx, { withCopilot: true });
        const before = await expectCopilotModels(sb, 3, 'After sign-in');
        check(/Only GitHub Copilot/.test(before.refused || ''), `Another extension could use a gateway model: ${before.refused}`);
        const ownTitles = await until(async () => (await sb.command('ws1', 'e2e.copilotModels')).smallTasks === 'mainAgent', QUIET_MS * 2, 1000);
        check(ownTitles, "Chat titles and commit messages still use GitHub's models");

        await openCopilotChat(sb);
        const list = await pickCopilotModel(sb, 'GW Neon');
        check(list.match(/GW Neon/g)?.length === 1, `Copilot lists a model twice: ${list}`);
        fs.writeFileSync(path.join(sb.folder('ws1'), 'shopping-list.txt'), 'milk\n');
        let t = Date.now();
        await askCopilot(sb, 'What is in this folder?');
        await expectInChat(sb, /pong from gateway gemini-4-neon\. The tool said: .*shopping-list/, 'The answer with the tool result did not show up');
        const [first, second] = copilotCalls(sb, t);
        check(first.surface === 'copilot-vscode' && first.effort === 'medium', `The gateway got ${JSON.stringify(first)}`);
        check(second.toolResults.at(-1)?.id.length > 1500, 'The tool call ID did not come back complete');

        ctx.backend.configure({ budgetUsedUp: true });
        t = Date.now();
        await askCopilot(sb, 'And now?');
        await expectInChat(sb, /You have used your \$25\.00 budget for today\./, 'The reason for the stop did not show up');
        await sleep(QUIET_MS / 3);
        check(copilotCalls(sb, t).length === 1, `Copilot asked ${copilotCalls(sb, t).length} times although the budget is used up`);
        ctx.backend.configure({ budgetUsedUp: false });

        // Antigravity in the same window must not notice any of this.
        await reopenIfNative(sb);
        await expectGateway(sb, 'ws1');

        ctx.backend.configure({ copilotEnabled: false });
        await sb.command('ws1', 'agyConnect.refreshUsage');
        // C4 keeps the single previously used model in the list marked "(not available)" so an open
        // chat explains why it stopped instead of prompting for GitHub sign-in; sign-out clears it.
        const whileOff = await expectCopilotModels(sb, 1, 'After the admin switched Copilot off');
        check(
          whileOff.names.every((n) => /\(not available\)$/i.test(String(n || ''))),
          `Expected retained model to be marked "(not available)", got: ${JSON.stringify(whileOff.names)}`,
        );
        ctx.backend.configure({ copilotEnabled: true });
        await sb.command('ws1', 'agyConnect.refreshUsage');
        await expectCopilotModels(sb, 3, 'After the admin switched Copilot on again');

        await confirmSignOut(sb);
        await expectServer(sb, 'ws1', 'native');
        const after = await expectCopilotModels(sb, 0, 'After sign-out');
        check(after.smallTasks !== 'mainAgent', 'Sign-out left our chat setting behind');
      });
    },
  },
  {
    id: 'copilot-cli',
    title: 'GitHub Copilot CLI uses the gateway models',
    async run(ctx) {
      const exe = await getCopilotCli();
      await ctx.attempt(async () => {
        const prepare = (sb) => {
          fs.mkdirSync(path.dirname(providersFile(sb)), { recursive: true });
          fs.writeFileSync(providersFile(sb), OWN_PROVIDERS);
          fs.writeFileSync(path.join(sb.folder('ws1'), 'shopping-list.txt'), 'milk\n');
        };
        const sb = await signedIn(ctx, { prepare });
        await expectCliModels(sb, 4, 'After sign-in');
        const ask = (question) =>
          sb.runTool(exe, ['-p', question, '--allow-all-tools', '--model', 'company-gateway/gemini-4-neon'], START_MS);

        let t = Date.now();
        const answer = await ask('What is in this folder?');
        check(answer.code === 0 && /pong from gateway gemini-4-neon\. The tool said: .*shopping-list/s.test(answer.out), `The CLI answered: ${answer.out.slice(-500)}`);
        const [first, second] = copilotCalls(sb, t);
        check(first.surface === 'copilot-cli' && first.effort === 'medium', `The gateway got ${JSON.stringify(first)}`);
        check(second.toolResults.at(-1)?.id.length > 1500, 'The tool call ID did not come back complete');

        ctx.backend.configure({ budgetUsedUp: true });
        t = Date.now();
        const stopped = await ask('And now?');
        check(/You have used your \$25\.00 budget for today\./.test(stopped.out), `The CLI did not say why it stopped: ${stopped.out.slice(-500)}`);
        check(copilotCalls(sb, t).length === 1, `The CLI asked ${copilotCalls(sb, t).length} times although the budget is used up`);
        ctx.backend.configure({ budgetUsedUp: false, copilotEnabled: false });
        await sb.command('ws1', 'agyConnect.refreshUsage');
        await expectCliModels(sb, 1, 'After the admin switched Copilot off');
        ctx.backend.configure({ copilotEnabled: true });
        await sb.command('ws1', 'agyConnect.refreshUsage');
        await expectCliModels(sb, 4, 'After the admin switched Copilot on again');

        await confirmSignOut(sb);
        await expectServer(sb, 'ws1', 'native');
        check(fs.readFileSync(providersFile(sb), 'utf8') === OWN_PROVIDERS, "Sign-out did not give the user's providers.json back");
        check(!fs.existsSync(path.join(sb.home, '.config', 'antigravity', 'copilot-cli.key')), 'Sign-out left the key behind');
      });
    },
  },
  {
    id: 'sign-in',
    title: 'Sign in while Antigravity is already running',
    async run(ctx) {
      for (let i = 0; i < ctx.repeat; i += 1) {
        await ctx.attempt(async () => {
          const sb = await ctx.newSandbox();
          await sb.start();
          await expectServer(sb, 'ws1', 'native');
          await sb.signIn();
          await expectGateway(sb, 'ws1');
        });
      }
    },
  },
  { id: 'reload-panel-open', title: 'Reload Window, Antigravity panel open', run: reloadRow(true) },
  { id: 'reload-panel-closed', title: 'Reload Window, panel closed', run: reloadRow(false) },
  { id: 'reopen-panel-open', title: 'Quit VS Code and reopen, panel open', run: reopenRow(true) },
  { id: 'reopen-panel-closed', title: 'Quit VS Code and reopen, panel closed', run: reopenRow(false) },
  {
    id: 'second-window',
    title: 'A second window was already open at sign-in',
    async run(ctx) {
      await ctx.attempt(async () => {
        const sb = await ctx.newSandbox();
        await sb.start();
        await expectServer(sb, 'ws1', 'native');
        sb.openWindow(sb.folder('ws2'));
        const before = await expectServer(sb, 'ws2', 'native');
        await sb.signIn('ws1');
        await expectGateway(sb, 'ws1');
        check(sb.state('ws2').pid === before.pid, 'The second window restarted without asking');
        const offer = await acceptRestart(sb, 'ws2');
        check(offer, `The second window did not offer a restart. ${describe(sb.state('ws2'))}. Status bar: ${await statusBar(sb, 'ws2')}`);
        await expectGateway(sb, 'ws2', { notPid: before.pid });
        await expectRequestWorks(sb, 'ws1');
      });
    },
  },
  {
    id: 'proxy-owner-closes',
    title: 'Close the window that runs the local proxy',
    async run(ctx) {
      await ctx.attempt(async () => {
        const sb = await twoWindows(ctx);
        const owner = proxyOwner(sb);
        check(owner, 'No window owns the local proxy');
        const other = owner === 'ws1' ? 'ws2' : 'ws1';
        const before = sb.state(other);
        // By the end of a working day the owner has replaced its refresh token many times.
        ctx.backend.configure({ expiresIn: 60, graceMs: 500 });
        for (let i = 0; i < 3; i += 1) {
          await sb.command(owner, 'agyConnect.refreshUsage');
          await sleep(1800);
        }
        const t = Date.now();
        sb.send(owner, 'workbench.action.closeWindow');
        await sleep(QUIET_MS);
        const refused = ctx.backend.since(t).filter((r) => r.refresh && r.refresh !== 'ok');
        check(!refused.length, `The broker refused the remaining window: ${refused[0]?.refresh}`);
        const after = await expectGateway(sb, other);
        check(after.pid === before.pid && after.port === before.port, 'The remaining window was restarted');
        check(after.config.mode === 'gateway', 'The remaining window lost the gateway settings');
        check(after.config.keyHash === before.config.keyHash, 'The local key changed under a running server');
      });
    },
  },
  {
    id: 'two-windows-restored',
    title: 'Two windows restored together',
    async run(ctx) {
      const sb = await twoWindows(ctx, { restoreWindows: 'all' });
      await repeatIn(ctx, sb, async () => {
        const old = { ws1: sb.state('ws1').pid, ws2: sb.state('ws2').pid };
        await sb.quit();
        await sb.start([]);
        const one = await expectGateway(sb, 'ws1', { notPid: old.ws1 });
        const two = await expectGateway(sb, 'ws2', { notPid: old.ws2 });
        check(one.config.url === two.config.url && one.config.keyHash === two.config.keyHash, 'The two windows ended on different ports or keys');
      });
    },
  },
  {
    id: 'port-taken',
    title: 'Port 8787 is taken by another app',
    async run(ctx) {
      await ctx.attempt(async () => {
        const squatter = http.createServer((_req, res) => res.end('another dev server'));
        await new Promise((resolve, reject) => {
          squatter.once('error', reject);
          squatter.listen(ctx.proxyPort, '127.0.0.1', resolve);
        });
        try {
          const sb = await ctx.newSandbox();
          await sb.start();
          await expectServer(sb, 'ws1', 'native');
          await sb.signIn();
          const state = await expectGateway(sb, 'ws1');
          check(!state.config.url.endsWith(`:${ctx.proxyPort}`), 'config.json points at the other app');
          await setPanel(sb, true);
          await expectGateway(sb, 'ws1', { notPid: await reload(sb) });
          const { pid } = sb.state('ws1');
          await sb.quit();
          await sb.start();
          await expectGateway(sb, 'ws1', { notPid: pid });
        } finally {
          squatter.close();
          squatter.closeAllConnections();
        }
      });
    },
  },
  {
    id: 'update-in-place',
    title: 'Update in place from the previous version',
    skip: (ctx) => (ctx.previousVsix ? null : 'no --previous-vsix given'),
    async run(ctx) {
      await ctx.attempt(async () => {
        const sb = await signedIn(ctx, { vsix: ctx.previousVsix });
        await setPanel(sb, true);
        const { pid } = sb.state('ws1');
        await sb.quit();
        await sb.install(ctx.vsix);
        const wanted = sb.installedVersion();
        await sb.start();
        const state = await expectGateway(sb, 'ws1', { notPid: pid });
        check(state.connect === wanted, `Version ${state.connect} is running, expected ${wanted}`);
        await expectGateway(sb, 'ws1', { notPid: await reload(sb) });
      });
    },
  },
  {
    id: 'sign-out',
    title: 'Sign out',
    async run(ctx) {
      await ctx.attempt(async () => {
        const sb = await signedIn(ctx);
        await reopenIfNative(sb);
        const before = await expectGateway(sb, 'ws1');
        const t = Date.now();
        await confirmSignOut(sb);
        const after = await expectServer(sb, 'ws1', 'native');
        check(after.port !== before.port || after.pid !== before.pid, 'Antigravity was not restarted');
        check(after.config.mode === 'native' && sb.configHasOnlyUserSettings(), "Signing out did not put the user's own config.json back");
        check(ctx.backend.since(t).some((r) => r.route?.endsWith('/revoke')), 'The device was not revoked at the broker');
        await sb.command('ws1', 'e2e.ask', [], 60_000);
        check(!ctx.backend.since(t).some((r) => r.generate), 'A request still went to the gateway after sign-out');
      });
    },
  },
  {
    id: 'empty-model-list',
    title: 'No models are enabled for the team',
    async run(ctx) {
      await ctx.attempt(async () => {
        const sb = await ctx.newSandbox();
        ctx.backend.configure({ allowedModels: [] });
        await sb.start();
        await expectServer(sb, 'ws1', 'native');
        await sb.signIn();
        // With nothing to list, Antigravity shows its built-in names, so only a request tells where it is connected.
        await expectServer(sb, 'ws1', 'built-in names');
        const t = Date.now();
        const answer = await sb.command('ws1', 'e2e.ask', [], 60_000);
        check(ctx.backend.since(t).some((r) => r.generate), `A request never reached the gateway: ${answer.error || answer.body}`);
        await sb.command('ws1', 'agyConnect.usageView.focus');
        let text = '';
        const told = await until(async () => {
          text = `${await sb.webviewText()}\n${await statusBar(sb, 'ws1')}`;
          return /No models are enabled for your team yet/i.test(text);
        }, QUIET_MS, 500);
        check(told, `Nothing says that no models are enabled. Shown: ${text.replaceAll(/\s+/g, ' ').slice(0, 300)}`);
        check(!/\bLive\b|\bnative\b/i.test(text), `The view still says it is live or native: ${text.replaceAll(/\s+/g, ' ').slice(0, 300)}`);
      });
    },
  },
];
