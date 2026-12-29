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

const VSCODE_VERSION = '1.146.0';
const VSCODE = {
  'linux-x64': ['linux-x64', 'cbdb7bde3d358c7297cf1d9d6adc16dfb1d0179501fb2c152df48593e39e3600'],
  'linux-arm64': ['linux-arm64', '99e503307fc9569a09e46dd39a0b41c8d13af7a0701eee3c6ec8255763bf23fc'],
  'darwin-x64': ['darwin-universal', 'd33abb5c7e8de3639f8c876b55eece0acc4f1c14db4a527e45651bd7d0e9a8b0'],
  'darwin-arm64': ['darwin-arm64', '6e8d27ee0c5a8f2aa3c43e373407eecd11c270c3fe7f46100ef682aac14bb648'],
  'win32-x64': ['win32-x64-archive', '0d47f5bbff72499c6a4a92f6d72dd8cc5ba4606185f624465032626614119d61'],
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
