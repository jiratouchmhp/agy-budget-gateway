// Fetches the pinned VS Code, Antigravity extension and `agy` binary from their public servers.
// Every download is checked against a SHA-256 below and kept in a cache folder.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const isWindows = process.platform === 'win32';
const platform = `${process.platform}-${process.arch}`;

const VSCODE_VERSION = '1.151.1';
const VSCODE = {
  'linux-x64': ['linux-x64', 'c1deb877948ed2fc6245ed022871e965c75111387ca7a379006008d5386e8255'],
  'linux-arm64': ['linux-arm64', '29b3a13fb1e730602330c96406a97a3afb57f95c9ec5d20e9fb59acd4b639404'],
  'darwin-x64': ['darwin-universal', 'c8e6fdcaa93db25b2259119b5ef99729a701285671d6b848c7ab34745aa21bf1'],
  'darwin-arm64': ['darwin-arm64', 'c802ae7f615d363eb5c1b7e69618b8abf5d7423be6cf513966054431a018e643'],
  'win32-x64': ['win32-x64-archive', '4e6ab3d7468ea9c0aeb743c81a38af44031605be9e410f62d6f830ed5e46d75a'],
};

const ANTIGRAVITY_VERSION = '1.14.0';
const ANTIGRAVITY_SHA256 = 'f01dafcc8d7fcf1e8f23178dd0de7f178c5b1485c331ccd87e03feb9b7ea0da1';

// The extension does not bundle `agy`. On first start it reads a public release manifest, downloads the
// binary from this bucket and puts it in ~/.gemini/bin. The tests put a pinned one there beforehand.
const AGY_VERSION = '1.6.4';
const AGY_BASE = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512';
const AGY = {
  'linux-x64': ['linux-x64/cli_linux_x64.tar.gz', '67034c90fbd89a50bf474a1031c2aef8a4af9233ee9bab085a103636cd417ff0'],
  'linux-arm64': ['linux-arm/cli_linux_arm64.tar.gz', 'eeade1b2b4f13bb950c1eceea202ba3ed3476ddc09a356ee442c711293361564'],
  'darwin-x64': ['darwin-x64/cli_mac_x64.tar.gz', '9429e0cc40d6c7cca1318101afb1896cfd5ac841b27ae7100b5293fa034ef5d7'],
  'darwin-arm64': ['darwin-arm/cli_mac_arm64.tar.gz', '3efb2d78bd8f0d22fa8114b04c915b242511fe7c857ebba16ab70a7126fa5ad8'],
  'win32-x64': ['windows-x64/cli_windows_x64.exe', 'a96005a611213c9136a0d54c3b842076c2ee93ee7fd40455e24bd84da1203018'],
};

// GitHub's own builds from the public npm registry. Only the row about the Copilot CLI needs one.
const COPILOT_CLI_VERSION = '1.0.129';
const COPILOT_CLI = {
  'linux-x64': '5ba0ebcdd6c60e35137f17396b1dd7eaf9d1c00cd86e0b9b98295c2e1ddf903a',
  'linux-arm64': '1bc81a192e5f7088b878f95cd77d26c937cad449d034f970d8ee8a1ba36eb4a4',
  'darwin-x64': '234e512739fba36c3c13c59a67427e0f41f38bc879a12ef6a369a59ed0b74748',
  'darwin-arm64': '46fadf38f617932319e431219628286cef58d66be912ce45e7bc7e0becbc7b16',
  'win32-x64': '4398ba6d3be99b9f89f189dbf779dd8da9d8f0677e4a2d8a734e590ad069e0d6',
};

const cacheDir = () => path.resolve(process.env.AGY_E2E_CACHE || path.join(os.tmpdir(), 'agy-connect-e2e-cache'));

export async function sha256(file) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

async function download(url, expected, name) {
  const target = path.join(cacheDir(), `${expected.slice(0, 12)}-${name}`);
  if (fs.existsSync(target) && (await sha256(target)) === expected) return target;
  fs.mkdirSync(cacheDir(), { recursive: true });
  const partial = `${target}.${process.pid}.part`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      console.log(`Downloading ${url}`);
      const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const hash = crypto.createHash('sha256');
      const tee = new Transform({
        transform(chunk, _encoding, done) {
          hash.update(chunk);
          done(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body), tee, fs.createWriteStream(partial));
      const actual = hash.digest('hex');
      if (actual !== expected) throw new Error(`SHA-256 is ${actual}, expected ${expected}`);
      fs.renameSync(partial, target);
      return target;
    } catch (err) {
      fs.rmSync(partial, { force: true });
      if (attempt === 3) throw new Error(`Could not download ${url}: ${err.message}`);
    }
  }
}

async function extract(archive, name) {
  const target = path.join(cacheDir(), name);
  if (fs.existsSync(target)) return target;
  const partial = `${target}.${process.pid}.part`;
  fs.rmSync(partial, { recursive: true, force: true });
  fs.mkdirSync(partial, { recursive: true });
  if (process.platform === 'darwin' && archive.endsWith('.zip')) {
    await run('ditto', ['-x', '-k', archive, partial]); // keeps the app bundle's links and signature
  } else {
    // Windows' own tar reads zip files. The GNU tar from Git, which may come first on PATH, does not.
    const tar = isWindows ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
    await run(tar, ['-xf', archive, '-C', partial]);
  }
  fs.renameSync(partial, target);
  return target;
}

function pinned(table, what) {
  if (!table[platform]) throw new Error(`No pinned ${what} for ${platform}. Set the matching AGY_E2E_* variable to a local copy.`);
  return table[platform];
}

/** Finds the main executable and command line script inside an unpacked VS Code. */
function locateVsCode(root) {
  const entries = fs.readdirSync(root);
  const app = root.endsWith('.app') ? root : entries.filter((e) => e.endsWith('.app')).map((e) => path.join(root, e))[0];
  if (app) {
    const macos = path.join(app, 'Contents', 'MacOS');
    const exe = ['Code', 'Electron'].map((f) => path.join(macos, f)).find((f) => fs.existsSync(f));
    return { exe, cli: path.join(app, 'Contents', 'Resources', 'app', 'out', 'cli.js') };
  }
  const names = isWindows ? ['Code.exe', 'code-oss.exe'] : ['code', 'code-oss'];
  // The Linux archive has one top folder, and newer Windows builds keep `resources` under a commit folder.
  const folders = [root, ...entries.map((e) => path.join(root, e))].filter((d) => fs.statSync(d).isDirectory());
  const exe = folders
    .flatMap((d) => names.map((n) => path.join(d, n)))
    .find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
  if (!exe) throw new Error(`No VS Code executable in ${root}`);
  const home = path.dirname(exe);
  const cli = [home, ...fs.readdirSync(home).map((e) => path.join(home, e))]
    .map((d) => path.join(d, 'resources', 'app', 'out', 'cli.js'))
    .find((f) => fs.existsSync(f));
  if (!cli) throw new Error(`No VS Code command line script in ${home}`);
  return { exe, cli };
}

export async function getCopilotCli() {
  if (process.env.AGY_E2E_COPILOT_CLI) return path.resolve(process.env.AGY_E2E_COPILOT_CLI);
  const name = `copilot-${platform}`;
  const archive = await download(
    `https://registry.npmjs.org/@github/${name}/-/${name}-${COPILOT_CLI_VERSION}.tgz`,
    pinned(COPILOT_CLI, 'Copilot CLI'),
    `${name}-${COPILOT_CLI_VERSION}.tgz`,
  );
  const folder = await extract(archive, `${name}-${COPILOT_CLI_VERSION}`);
  return path.join(folder, 'package', isWindows ? 'copilot.exe' : 'copilot');
}

export async function getTools() {
  const { AGY_E2E_VSCODE, AGY_E2E_ANTIGRAVITY_VSIX, AGY_E2E_AGY } = process.env;

  let vscodeRoot = AGY_E2E_VSCODE && path.resolve(AGY_E2E_VSCODE);
  if (!vscodeRoot) {
    const [build, hash] = pinned(VSCODE, 'VS Code');
    const name = `vscode-${VSCODE_VERSION}-${build}`;
    const archive = await download(
      `https://update.code.visualstudio.com/${VSCODE_VERSION}/${build}/stable`,
      hash,
      `${name}${process.platform === 'linux' ? '.tar.gz' : '.zip'}`,
    );
    vscodeRoot = await extract(archive, name);
  }

  const antigravityVsix = AGY_E2E_ANTIGRAVITY_VSIX
    ? path.resolve(AGY_E2E_ANTIGRAVITY_VSIX)
    : await download(
        `https://open-vsx.org/api/Google/google-antigravity/${ANTIGRAVITY_VERSION}/file/Google.google-antigravity-${ANTIGRAVITY_VERSION}.vsix`,
        ANTIGRAVITY_SHA256,
        `google-antigravity-${ANTIGRAVITY_VERSION}.vsix`,
      );

  let agy = AGY_E2E_AGY && path.resolve(AGY_E2E_AGY);
  if (!agy) {
    const [file, hash] = pinned(AGY, 'agy binary');
    agy = await download(`${AGY_BASE}/${file}`, hash, path.basename(file));
    if (file.endsWith('.tar.gz')) agy = path.join(await extract(agy, `agy-${AGY_VERSION}-${platform}`), 'antigravity');
  }

  return {
    ...locateVsCode(vscodeRoot),
    antigravityVsix,
    agy,
    versions: {
      vscode: AGY_E2E_VSCODE ? 'local copy' : VSCODE_VERSION,
      antigravity: AGY_E2E_ANTIGRAVITY_VSIX ? 'local copy' : ANTIGRAVITY_VERSION,
      agy: AGY_E2E_AGY ? 'local copy' : AGY_VERSION,
    },
  };
}
