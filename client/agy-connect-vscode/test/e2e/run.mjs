#!/usr/bin/env node
// Runs real VS Code with the published Antigravity extension and this extension against a mock gateway,
// and checks which models Antigravity's own server ends up with. See --help.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildVsix } from '../../scripts/build_vsix.mjs';
import { getTools, sha256 } from './downloads.mjs';
import { startBackend } from './mock_backend.mjs';
import { ROWS } from './rows.mjs';
import { freePort, isPortFree, killAll, Sandbox, startDisplay } from './vscode.mjs';

const HELP = `Usage: node test/e2e/run.mjs [options]

  --vsix <file>            Extension to test. Default: build it from this checkout.
  --previous-vsix <file>   Older build for the update-in-place row. Without it that row is skipped.
  --repeat <n>             Tries for the sign-in, reload, reopen and restore rows. Default: 5.
  --only <id,id>           Run only these rows.
  --out <folder>           Where to put results.json, and logs and screenshots of failures.
  --list                   Print the row ids.

Environment (local copies instead of downloads; these are not checksum-checked):
  AGY_E2E_VSCODE             unpacked VS Code folder, or the .app on macOS
  AGY_E2E_ANTIGRAVITY_VSIX   Antigravity extension
  AGY_E2E_AGY                agy binary
  AGY_E2E_COPILOT_CLI        Copilot CLI binary
  AGY_E2E_CACHE              download cache. Default: a folder in the system's temporary folder.

Nothing outside temporary folders is touched. Exit code 1 means at least one row failed.`;

const here = path.dirname(fileURLToPath(import.meta.url));
const TRY_LIMIT_MS = 6 * 60_000 * (process.env.CI ? 2 : 1);

function readOptions() {
  const { values } = parseArgs({
    options: {
      vsix: { type: 'string' },
      'previous-vsix': { type: 'string' },
      repeat: { type: 'string', default: '5' },
      only: { type: 'string' },
      out: { type: 'string' },
      list: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const repeat = Number(values.repeat);
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error('--repeat needs a whole number, 1 or higher');
  const only = values.only?.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = only?.filter((id) => !ROWS.some((r) => r.id === id));
  if (unknown?.length) throw new Error(`Unknown row: ${unknown.join(', ')}. Use --list to see them.`);
  for (const name of ['vsix', 'previous-vsix']) {
    if (!values[name]) continue;
    values[name] = path.resolve(values[name]);
    if (!fs.existsSync(values[name])) throw new Error(`No such file: ${values[name]}`);
  }
  return { ...values, repeat, rows: only ? ROWS.filter((r) => only.includes(r.id)) : ROWS };
}

function withLimit(promise, ms) {
  let timer;
  const limit = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Gave up after ${ms / 60_000} minutes`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

async function runRow(row, shared, outDir) {
  const tries = [];
  let sandbox = null;
  let count = 0;
  const saveEvidence = async (label) => {
    if (sandbox) await sandbox.collect(path.join(outDir, `${row.id}-${label}`)).catch((err) => console.log(`  could not save logs: ${err.message}`));
  };
  const ctx = {
    ...shared,
    async newSandbox({ vsix = shared.vsix, ...options } = {}) {
      if (sandbox) await sandbox.dispose();
      shared.backend.reset();
      shared.sandboxes += 1;
      sandbox = new Sandbox({ ...shared, name: `s${shared.sandboxes}`, ...options });
      await sandbox.create({ vsix });
      if (vsix === shared.vsix) shared.vsixVersion = sandbox.installedVersion();
      return sandbox;
    },
    async attempt(action) {
      count += 1;
      const began = Date.now();
      let error = null;
      try {
        await withLimit(action(), TRY_LIMIT_MS);
      } catch (err) {
        error = err.message;
        await saveEvidence(`try${count}`);
      }
      const seconds = Math.round((Date.now() - began) / 100) / 10;
      tries.push({ ok: !error, seconds, ...(error ? { error } : {}) });
      console.log(`  ${error ? 'FAIL' : 'ok  '} ${row.id} #${count} (${seconds}s)${error ? ` ${error}` : ''}`);
      if (error?.startsWith('Gave up')) throw new Error(error); // the action may still be running, so stop this row
    },
  };

  const began = Date.now();
  let error;
  try {
    await row.run(ctx);
  } catch (err) {
    // Preparing the row failed, so whatever it was meant to show was not shown.
    error = err.message;
    console.log(`  FAIL ${row.id}: ${error}`);
    await saveEvidence('setup');
  } finally {
    if (sandbox) await sandbox.dispose();
  }
  const passed = tries.filter((t) => t.ok).length;
  return {
    id: row.id,
    title: row.title,
    status: !error && tries.length && passed === tries.length ? 'pass' : 'fail',
    passed,
    total: tries.length,
    seconds: Math.round((Date.now() - began) / 1000),
    ...(error ? { error } : {}),
    tries,
  };
}

function printSummary({ versions, vsix, rows }) {
  console.log(`\nVS Code ${versions.vscode}, Antigravity ${versions.antigravity}, agy ${versions.agy}, on ${process.platform}-${process.arch}`);
  console.log(`AI Enterprise Gateway ${vsix.version} (${vsix.file}, sha256 ${vsix.sha256.slice(0, 12)})\n`);
  const width = Math.max(...rows.map((r) => r.title.length));
  for (const r of rows) {
    const score = r.status === 'skip' ? r.reason : `${r.passed}/${r.total}  ${r.seconds}s`;
    console.log(`${r.status.toUpperCase().padEnd(5)} ${r.title.padEnd(width)}  ${score}`);
    const first = r.error || r.tries?.find((t) => !t.ok)?.error;
    if (first) console.log(`      ${first}`);
  }
}

async function main() {
  const options = readOptions();
  if (options.help) return console.log(HELP);
  if (options.list) return ROWS.forEach((r) => console.log(`${r.id.padEnd(22)} ${r.title}`));

  // Short on purpose: macOS limits the path of the sockets VS Code keeps in here to about 100 characters.
  const base = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'agy-e2e-')));
  const outDir = path.resolve(options.out || path.join(os.tmpdir(), `agy-connect-e2e-results-${Date.now()}`));
  fs.mkdirSync(outDir, { recursive: true });

  let display = null;
  let backend = null;
  let cleaning = null;
  const cleanUp = () => {
    cleaning ??= (async () => {
      await killAll(root);
      backend?.close();
      display?.stop();
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      } catch (err) {
        console.log(`Could not remove ${root}: ${err.message}`);
      }
    })();
    return cleaning;
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => cleanUp().finally(() => process.exit(1)));

  try {
    const vsix = options.vsix || path.join(root, 'agy-connect.vsix');
    if (!options.vsix) buildVsix({ rootDir: path.resolve(here, '..', '..'), outPath: vsix });
    const tools = await getTools();
    display = await startDisplay();
    backend = await startBackend({ dir: root, logFile: path.join(root, 'backend.jsonl') });
    const defaultPortFree = await isPortFree(8787);
    if (!defaultPortFree) console.log('Port 8787 is in use on this machine, so these runs use another one.');

    const shared = {
      root,
      tools,
      backend,
      display: display?.display,
      proxyPort: defaultPortFree ? 8787 : await freePort(),
      vsix,
      previousVsix: options['previous-vsix'],
      repeat: options.repeat,
      sandboxes: 0,
    };
    const rows = [];
    for (const row of options.rows) {
      const reason = row.skip?.(shared);
      console.log(`\n${row.title}${reason ? ` (skipped: ${reason})` : ''}`);
      rows.push(reason ? { id: row.id, title: row.title, status: 'skip', reason } : await runRow(row, shared, outDir));
    }

    const result = {
      ok: rows.every((r) => r.status !== 'fail'),
      platform: `${process.platform}-${process.arch}`,
      versions: tools.versions,
      vsix: { file: path.basename(vsix), version: shared.vsixVersion, sha256: await sha256(vsix) },
      repeat: options.repeat,
      rows,
    };
    fs.writeFileSync(path.join(outDir, 'results.json'), `${JSON.stringify(result, null, 2)}\n`);
    const requests = path.join(root, 'backend.jsonl');
    if (!result.ok && fs.existsSync(requests)) fs.copyFileSync(requests, path.join(outDir, 'backend.jsonl'));
    printSummary(result);
    console.log(`\n${result.ok ? 'All rows passed.' : 'Some rows failed.'} Results: ${outDir}`);
    process.exitCode = result.ok ? 0 : 1;
  } finally {
    await cleanUp();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
