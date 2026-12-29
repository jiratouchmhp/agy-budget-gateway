import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import { actions as handbookActions, build, checkConfig, ConfigError } from '../src/index.ts';
import type { Action, BuildOptions, Config, Step } from '../src/index.ts';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'build-'));
after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

let folders = 0;
function newFolder(): string {
  folders += 1;
  const folder = path.join(base, String(folders));
  fs.mkdirSync(folder);
  return folder;
}

const remove = (file: string) => fs.rmSync(file, { recursive: true, force: true });

/** All files below a folder, also the ones with a dot in front. */
function listAll(folder: string, prefix = ''): string[] {
  if (!fs.existsSync(folder)) return [];
  return fs
    .readdirSync(folder, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? listAll(path.join(folder, e.name), `${prefix}${e.name}/`) : [prefix + e.name]))
    .sort();
}

/** A project folder. The cache is somewhere else, so that several projects can share it. */
function project(files: Record<string, string> = {}, cacheDir = newFolder()) {
  const root = newFolder();
  const full = (file: string) => path.join(root, file);
  const p = {
    root,
    cacheDir,
    full,
    /** Makes a new file, also when there is one already. */
    put(file: string, data: string | Buffer) {
      remove(full(file));
      fs.mkdirSync(path.dirname(full(file)), { recursive: true });
      fs.writeFileSync(full(file), data);
    },
    remove: (...names: string[]) => names.forEach((file) => remove(full(file))),
    text: (file: string) => (fs.existsSync(full(file)) ? fs.readFileSync(full(file), 'utf8') : null),
    /** Path, text and execute permission of all files below some folders. */
    tree: (...names: string[]) =>
      Object.fromEntries(
        names
          .flatMap((name) => (fs.existsSync(full(name)) && fs.statSync(full(name)).isFile() ? [name] : listAll(full(name), `${name}/`)))
          .map((file) => [file, `${fs.statSync(full(file)).mode & 0o100 ? 'x' : '-'} ${fs.readFileSync(full(file), 'utf8')}`]),
      ),
    async build(steps: Step[], actions: Record<string, Action>, more: Partial<BuildOptions> = {}) {
      const result = await build({ root, cacheDir, config: { steps }, actions, ...more });
      return { ...result, status: Object.fromEntries(result.steps.map((step) => [step.name, step.status])) };
    },
  };
  for (const [file, text] of Object.entries(files)) p.put(file, text);
  return p;
}

const act = (run: Action['run'], version = 1): Action => ({ version, run });
const read = (root: string, file: string) => fs.readFileSync(path.join(root, file), 'utf8');
function write(root: string, file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

/** A promise that is resolved from outside. */
function signal() {
  let resolve = () => {};
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Turns "waits forever" into an error. When all is well, the clock plays no part. */
async function soon(promise: Promise<unknown>, what: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} never happened`)), 4000)));
  try {
    await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Files added to a cache directory since `before`, allowing dot-prefixed layouts while ignoring `.lock`. */
function addedCacheFiles(cacheDir: string, before: Set<string>): string[] {
  const added = listAll(cacheDir).filter((file) => !before.has(file) && !/(^|\/)\.lock(\/|$)/.test(file));
  const visible = added.filter((file) => !path.basename(file).startsWith('.'));
  return visible.length > 0 ? visible : added;
}

/** Cuts a cached file in half (or removes it when empty) regardless of its internal encoding. */
function damageFile(file: string): void {
  const data = fs.readFileSync(file);
  if (data.length === 0) remove(file);
  else fs.writeFileSync(file, data.subarray(0, data.length >> 1));
}

/** Waits until `check()` becomes true, bounded by `soon`. */
async function waitFor(check: () => boolean, what: string): Promise<void> {
  if (check()) return;
  const ready = signal();
  const timer = setInterval(() => {
    if (check()) ready.resolve();
  }, 5);
  try {
    await soon(ready.promise, what);
  } finally {
    clearInterval(timer);
  }
}

/** Lets everything else in this process that can go on do so. */
async function letOthersRun(): Promise<void> {
  for (let i = 0; i < 200; i += 1) await fs.promises.stat(base);
}

test('a change reaches every later step in the same build', async () => {
  const p = project({ 'src/list.txt': 'a b', 'src/title.txt': 'Old' });
  let answer = 'yes';
  const actions = {
    collect: act(({ root }) => {
      write(root, 'gen/list.txt', read(root, 'src/list.txt'));
      write(root, 'gen/title.txt', read(root, 'src/title.txt'));
    }),
    count: act(({ root }) => write(root, 'gen/count.txt', String(read(root, 'gen/list.txt').split(' ').length))),
    ask: act(({ root }) => write(root, 'gen/answer.txt', answer)),
    page: act(({ root }) => write(root, 'dist/page.txt', ['title', 'count', 'answer'].map((f) => read(root, `gen/${f}.txt`)).join(' '))),
  };
  const steps: Step[] = [
    { name: 'page', action: 'page', outputs: ['dist/page.txt'], after: ['count', 'ask'] },
    { name: 'count', action: 'count', outputs: ['gen/count.txt'], after: ['collect'] },
    { name: 'collect', action: 'collect', inputs: ['src/'], outputs: ['gen/list.txt', 'gen/title.txt'] },
    { name: 'ask', action: 'ask', outputs: ['gen/answer.txt'], cache: false },
  ];
  await p.build(steps, actions);
  assert.equal(p.text('dist/page.txt'), 'Old 2 yes');
  p.put('src/list.txt', 'a b c');
  await p.build(steps, actions);
  assert.equal(p.text('dist/page.txt'), 'Old 3 yes');
  // The step in the middle writes the same as before. The last one also reads what the first one wrote.
  p.put('src/title.txt', 'New');
  await p.build(steps, actions);
  assert.equal(p.text('dist/page.txt'), 'New 3 yes');
  answer = 'no';
  await p.build(steps, actions);
  assert.equal(p.text('dist/page.txt'), 'New 3 no');
});

test('a step does not run when nothing it uses has changed', async () => {
  const p = project({ 'src/a.txt': 'one  two', 'src/b.txt': 'three' });
  const actions = {
    tidy: act(({ root }) => write(root, 'gen/a.txt', read(root, 'src/a.txt').replace(/ +/g, ' '))),
    ask: act(({ root }) => write(root, 'gen/answer.txt', 'yes')),
    page: act(({ root }) => write(root, 'dist/page.txt', read(root, 'gen/a.txt') + read(root, 'src/more/c.txt'))),
    check: act(({ root }) => void read(root, 'src/b.txt')),
  };
  p.put('src/more/c.txt', 'four');
  const page = {
    name: 'page', action: 'page', inputs: ['src/more/', 'src/b.txt'], outputs: ['dist/page.txt', 'dist/extra/'], after: ['tidy', 'ask'],
    env: ['ONE', 'TWO'], settings: { size: 1, deep: [{ x: 1, y: { v: 1, w: 2 } }] },
  };
  const steps = (last: Step = page): Step[] => [
    { name: 'tidy', action: 'tidy', inputs: ['src/a.txt'], outputs: ['gen/a.txt'] },
    { name: 'ask', action: 'ask', outputs: ['gen/answer.txt'], cache: false },
    last,
    { name: 'check', action: 'check', inputs: ['src/b.txt'] },
  ];
  const env = { ONE: '1' };
  assert.deepEqual((await p.build(steps(), actions, { env })).status, { tidy: 'ran', ask: 'ran', page: 'ran', check: 'ran' });
  const idle = { tidy: 'cached', ask: 'ran', page: 'cached', check: 'cached' };
  assert.deepEqual((await p.build(steps(), actions, { env })).status, idle, 'nothing happened');

  fs.utimesSync(p.full('src/b.txt'), 1, 1);
  assert.deepEqual((await p.build(steps(), actions, { env })).status, idle, 'other time stamp');
  assert.deepEqual((await p.build(steps(), actions, { env: { ...env, OTHER: 'x' } })).status, idle, 'variable that is not listed');
  p.put('src/more/.c.txt.swp', 'x');
  p.put('src/more/.editor/state', 'x');
  assert.deepEqual((await p.build(steps(), actions, { env })).status, idle, 'files of an editor');
  const turned: Step = {
    settings: { deep: [{ y: { w: 2, v: 1 }, x: 1 }], size: 1 }, env: ['TWO', 'ONE'], after: ['ask', 'tidy'],
    outputs: ['dist/extra/', 'dist/page.txt'], inputs: ['src/b.txt', 'src/more/'], action: 'page', name: 'page',
  };
  assert.deepEqual((await p.build(steps(turned), actions, { env })).status, idle, 'other order');

  // Step names do not affect the cache key, and `./` / `..` output paths normalize to the same key.
  const renamed: Step = { ...page, name: 'pageRenamed', outputs: ['./dist/page.txt', 'dist/sub/../extra/'] };
  assert.deepEqual(
    (await p.build(steps(renamed), actions, { env })).status,
    { tidy: 'cached', ask: 'ran', pageRenamed: 'cached', check: 'cached' },
    'renamed step and unnormalized output paths',
  );

  p.put('src/a.txt', 'one   two');
  assert.deepEqual((await p.build(steps(), actions, { env })).status, { ...idle, tidy: 'ran' }, 'the step before wrote the same');
});

test('every difference in the input files counts', async () => {
  const p = project({ 'src/a.txt': 'one', 'src/b.txt': 'two' });
  const describe = (root: string) =>
    listAll(path.join(root, 'src'))
      .map((name) => {
        const file = path.join(root, 'src', name);
        return `${name} ${fs.statSync(file).mode & 0o100 ? 'x' : '-'} ${fs.readFileSync(file).toString('hex')}`;
      })
      .join('\n');
  const actions = { pack: act(({ root }) => write(root, 'out.txt', describe(root))) };
  const steps = [{ name: 'pack', action: 'pack', inputs: ['src/'], outputs: ['out.txt'] }];
  const changes: Record<string, () => void> = {
    'first build': () => {},
    'other text of the same size': () => p.put('src/a.txt', 'eno'),
    'text moves to the next file': () => (p.put('src/a.txt', 'enot'), p.put('src/b.txt', 'wo')),
    'two files swap their text': () => (p.put('src/a.txt', 'wo'), p.put('src/b.txt', 'enot')),
    'a file gets another name': () => fs.renameSync(p.full('src/b.txt'), p.full('src/c.txt')),
    'a file moves to a folder': () => (p.remove('src/c.txt'), p.put('src/c/txt', 'enot')),
    'an empty file is added': () => p.put('src/d.txt', ''),
    'bytes that are no text': () => p.put('src/a.txt', Buffer.from([0xff])),
    'other bytes that are no text': () => p.put('src/a.txt', Buffer.from([0xfe])),
    'execute permission': () => fs.chmodSync(p.full('src/d.txt'), 0o755),
    'a file is deleted': () => p.remove('src/a.txt'),
  };
  for (const [what, change] of Object.entries(changes)) {
    change();
    for (const name of listAll(p.full('src'))) fs.utimesSync(p.full(`src/${name}`), 1000, 1000);
    assert.deepEqual((await p.build(steps, actions)).status, { pack: 'ran' }, what);
    assert.equal(p.text('out.txt'), describe(p.root), what);
  }
});

test('settings, variables, the version of the action and the output paths count', async () => {
  const p = project();
  const show = (version: number) => ({
    show: act(({ root, settings, env }) => write(root, 'out.txt', `${version} ${JSON.stringify(settings)} ${env.LABEL}`), version),
  });
  const step = { name: 'show', action: 'show', env: ['LABEL'], outputs: ['out.txt'], settings: { size: 1, tags: ['a', 'b'], deep: [{ x: 1 }] } };
  const { settings } = step;
  const states: Record<string, [Step, Record<string, string>, number]> = {
    'first build': [step, {}, 1],
    'text and not a number': [{ ...step, settings: { ...settings, size: '1' } }, {}, 1],
    'other order in a list': [{ ...step, settings: { ...settings, tags: ['b', 'a'] } }, {}, 1],
    'change deep inside': [{ ...step, settings: { ...settings, deep: [{ x: 2 }] } }, {}, 1],
    'empty variable': [step, { LABEL: '' }, 1],
    'other variable': [step, { LABEL: 'x' }, 1],
    'other version': [step, {}, 2],
  };
  for (const [what, [now, env, version]] of Object.entries(states)) {
    assert.deepEqual((await p.build([now], show(version), { env })).status, { show: 'ran' }, what);
    assert.equal(p.text('out.txt'), `${version} ${JSON.stringify(now.settings)} ${env.LABEL}`, what);
  }

  // Switching to another action name with the same version and identical inputs/outputs/settings/env misses cache.
  const bothActions = {
    ...show(1),
    showAlt: act(({ root, settings, env }) => write(root, 'out.txt', `alt ${JSON.stringify(settings)} ${env.LABEL}`), 1),
  };
  assert.deepEqual((await p.build([step], bothActions)).status, { show: 'cached' }, 'same action hits cache');
  assert.deepEqual((await p.build([{ ...step, action: 'showAlt' }], bothActions)).status, { show: 'ran' }, 'other action name');
  assert.equal(p.text('out.txt'), `alt ${JSON.stringify(step.settings)} undefined`);

  // The second file was forgotten in the config at first.
  const actions = { bundle: act(({ root }) => (write(root, 'app.js', 'code'), write(root, 'app.map', 'map'))) };
  await p.build([{ name: 'bundle', action: 'bundle', outputs: ['app.js'] }], actions);
  p.remove('app.js', 'app.map');
  await p.build([{ name: 'bundle', action: 'bundle', outputs: ['app.js', 'app.map'] }], actions);
  assert.deepEqual([p.text('app.js'), p.text('app.map')], ['code', 'map']);
});

test('an action gets only its own variables and its own copy of the settings', async () => {
  const p = project();
  const seen: unknown[] = [];
  const actions = {
    greedy: act(({ root, settings, env }) => {
      seen.push([Object.entries(env).filter(([, value]) => value !== undefined), [...settings.tags]]);
      write(root, settings.to[0], 'x');
      settings.tags.push('more');
      settings.to = [];
      delete settings.size;
    }),
  };
  const shared = ['a'];
  const steps: Step[] = [
    { name: 'one', action: 'greedy', env: ['ONE', 'NOT_SET'], outputs: ['one.txt'], settings: { tags: shared, to: ['one.txt'], size: 1 } },
    { name: 'two', action: 'greedy', after: ['one'], outputs: ['two.txt'], settings: { tags: shared, to: ['two.txt'], size: 1 } },
  ];
  const before = structuredClone(steps);
  const env = { ONE: '1', TOKEN: 'secret' };
  assert.deepEqual((await p.build(steps, actions, { env })).status, { one: 'ran', two: 'ran' });
  assert.deepEqual(seen, [[[['ONE', '1']], ['a']], [[], ['a']]]);
  assert.deepEqual(steps, before);
  assert.deepEqual((await p.build(steps, actions, { env })).status, { one: 'cached', two: 'cached' });
});

test('missing, changed and extra output files are put right without a run', async () => {
  const p = project({ 'src.txt': 'v1' });
  const actions = {
    make: act(({ root }) => {
      const text = read(root, 'src.txt');
      write(root, 'out/index.txt', `index ${text}`);
      write(root, 'out/sub/deep.txt', `deep ${text}`);
      write(root, 'run.sh', `echo ${text}`);
      fs.chmodSync(path.join(root, 'run.sh'), 0o755);
    }),
  };
  const steps = [{ name: 'make', action: 'make', inputs: ['src.txt'], outputs: ['out/', 'run.sh'] }];
  await p.build(steps, actions);
  const right = p.tree('out', 'run.sh');
  assert.equal(right['run.sh'], 'x echo v1');
  const accidents: Record<string, () => void> = {
    'a file is gone': () => p.remove('out/index.txt'),
    'everything is gone': () => p.remove('out', 'run.sh'),
    'a file has other text': () => p.put('out/sub/deep.txt', 'deep v7'),
    'there is another file': () => p.put('out/sub/other.txt', 'x'),
    'there is another folder': () => p.put('out/more/other.txt', 'x'),
    'there is an empty folder': () => fs.mkdirSync(p.full('out/empty-extra/nested'), { recursive: true }),
    'the execute permission is gone': () => fs.chmodSync(p.full('run.sh'), 0o644),
    'the step ran for another source': () => {},
  };
  for (const [what, happens] of Object.entries(accidents)) {
    happens();
    assert.deepEqual((await p.build(steps, actions)).status, { make: 'cached' }, what);
    assert.deepEqual(p.tree('out', 'run.sh'), right, what);
    if (what === 'there is another folder') {
      assert.equal(fs.lstatSync(p.full('out/more'), { throwIfNoEntry: false }), undefined, 'extra folder removed');
    }
    if (what === 'there is an empty folder') {
      assert.equal(fs.lstatSync(p.full('out/empty-extra'), { throwIfNoEntry: false }), undefined, 'empty extra folder removed');
    }
    if (what === 'the execute permission is gone') {
      p.put('src.txt', 'v2');
      assert.deepEqual((await p.build(steps, actions)).status, { make: 'ran' });
      p.put('src.txt', 'v1');
    }
  }
});

test('a file can take the place of a folder and the other way round', async () => {
  const p = project();
  const actions = {
    guide: act(({ root }) => {
      if (read(root, 'src.txt') === 'short') write(root, 'out/guide', 'all of it');
      else for (const part of ['one', 'two']) write(root, `out/guide/${part}`, part);
    }),
  };
  const steps = [{ name: 'guide', action: 'guide', inputs: ['src.txt'], outputs: ['out/'] }];
  for (const status of ['ran', 'cached']) {
    p.put('src.txt', 'short');
    assert.deepEqual((await p.build(steps, actions)).status, { guide: status });
    assert.deepEqual(p.tree('out'), { 'out/guide': '- all of it' });
    p.put('src.txt', 'long');
    assert.deepEqual((await p.build(steps, actions)).status, { guide: status });
    assert.deepEqual(p.tree('out'), { 'out/guide/one': '- one', 'out/guide/two': '- two' });
  }
});

test('files that are right keep their time stamps', async () => {
  const p = project({ 'src.txt': 'v1' });
  const actions = {
    make: act(({ root }) => {
      write(root, 'out/same.txt', 'same');
      write(root, 'out/sub/same.txt', 'same');
      write(root, 'out/text.txt', read(root, 'src.txt'));
      write(root, 'page.txt', 'page');
    }),
  };
  const steps = [{ name: 'make', action: 'make', inputs: ['src.txt'], outputs: ['out/', 'page.txt'] }];
  const names = ['out/same.txt', 'out/sub/same.txt', 'out/text.txt', 'page.txt'];
  const makeOld = () => names.forEach((file) => fs.utimesSync(p.full(file), 1000, 1000));
  const written = () => names.filter((file) => fs.statSync(p.full(file)).mtimeMs !== 1_000_000);

  await p.build(steps, actions);
  makeOld();
  assert.deepEqual((await p.build(steps, actions)).status, { make: 'cached' });
  assert.deepEqual(written(), [], 'nothing happened');

  p.remove('page.txt');
  p.put('out/extra.txt', 'x');
  await p.build(steps, actions);
  assert.deepEqual(written(), ['page.txt'], 'one file was gone and one too many');

  p.put('src.txt', 'v2');
  await p.build(steps, actions);
  makeOld();
  p.put('src.txt', 'v1');
  assert.deepEqual((await p.build(steps, actions)).status, { make: 'cached' });
  assert.equal(p.text('out/text.txt'), 'v1');
  assert.deepEqual(written(), ['out/text.txt'], 'back to an older source');
});

test('output files whose name starts with a dot count like all others', async () => {
  const p = project({ 'src/index.txt': 'i1', 'src/list.txt': 'l1' });
  const actions = {
    collect: act(({ root }) => {
      write(root, 'gen/.index', read(root, 'src/index.txt'));
      write(root, 'gen/.parts/one', 'part');
      write(root, 'gen/list.txt', read(root, 'src/list.txt'));
    }),
    page: act(({ root }) => write(root, 'dist/page.txt', `${read(root, 'gen/.index')} ${read(root, 'gen/list.txt')}`)),
  };
  const steps: Step[] = [
    { name: 'collect', action: 'collect', inputs: ['src/'], outputs: ['gen/'] },
    { name: 'page', action: 'page', inputs: ['gen/'], outputs: ['dist/page.txt'], after: ['collect'] },
  ];
  await p.build(steps, actions);
  const right = p.tree('gen');
  p.remove('gen');
  assert.deepEqual((await p.build(steps, actions)).status, { collect: 'cached', page: 'cached' });
  assert.deepEqual(p.tree('gen'), right);
  p.put('gen/.extra', 'x');
  p.put('gen/.index', 'changed');
  await p.build(steps, actions);
  assert.deepEqual(p.tree('gen'), right);
  p.put('src/index.txt', 'i2');
  await p.build(steps, actions);
  assert.equal(p.text('dist/page.txt'), 'i2 l1');
});

test('editing an output does not change the stored result', async () => {
  const p = project({ 'src.txt': 'text' });
  const actions = { copy: act(({ root }) => write(root, 'dist/a.txt', read(root, 'src.txt'))) };
  const steps = [{ name: 'copy', action: 'copy', inputs: ['src.txt'], outputs: ['dist/'] }];
  await p.build(steps, actions);
  for (const when of ['after the run', 'after it came from the cache']) {
    fs.appendFileSync(p.full('dist/a.txt'), ' and more');
    assert.deepEqual((await p.build(steps, actions)).status, { copy: 'cached' }, when);
    assert.equal(p.text('dist/a.txt'), 'text', when);
  }
});

test('a damaged result is not used and gets replaced', async () => {
  const p = project({ 'src.txt': 'some text' });
  const actions = {
    make: act(({ root }) => {
      for (const file of ['out/one.txt', 'out/sub/two.txt', 'three.txt']) write(root, file, `${file} ${read(root, 'src.txt')}`);
    }),
  };
  const steps = [{ name: 'make', action: 'make', inputs: ['src.txt'], outputs: ['out/', 'three.txt'] }];
  await p.build(steps, actions);
  const right = p.tree('out', 'three.txt');
  const good = newFolder();
  fs.cpSync(p.cacheDir, good, { recursive: true });
  for (const file of listAll(good)) {
    const data = fs.readFileSync(path.join(good, file));
    for (const [what, rest] of Object.entries({ missing: null, empty: 0, 'cut off': data.length >> 1 })) {
      remove(p.cacheDir);
      fs.cpSync(good, p.cacheDir, { recursive: true });
      remove(path.join(p.cacheDir, file));
      if (rest !== null) fs.writeFileSync(path.join(p.cacheDir, file), data.subarray(0, rest));
      p.remove('out', 'three.txt');
      assert.equal((await p.build(steps, actions)).ok, true, `${what} ${file}`);
      assert.deepEqual(p.tree('out', 'three.txt'), right, `${what} ${file}`);
      p.remove('out', 'three.txt');
      assert.deepEqual((await p.build(steps, actions)).status, { make: 'cached' }, `after ${what} ${file}`);
      assert.deepEqual(p.tree('out', 'three.txt'), right, `after ${what} ${file}`);
    }
  }

  // A damaged entry is actually removed from cacheDir when found, even if the rebuild fails without storing a replacement.
  const q = project({ 'src.txt': 'keep-me' });
  let failRebuild = false;
  const qActions = {
    seed: act(({ root }) => write(root, 'seed.txt', 's')),
    make: act(({ root }) => {
      if (failRebuild) throw new Error('rebuild failed');
      write(root, 'out.txt', 'PAYLOAD-'.repeat(8));
    }),
  };
  const qStep: Step = { name: 'make', action: 'make', inputs: ['src.txt'], outputs: ['out.txt'] };
  await q.build([{ name: 'seed', action: 'seed', outputs: ['seed.txt'] }], qActions);
  const before = new Set(listAll(q.cacheDir));
  await q.build([qStep], qActions);
  const added = addedCacheFiles(q.cacheDir, before);
  assert.ok(added.length > 0, 'entry added files to cache');
  const qSnap = newFolder();
  fs.cpSync(q.cacheDir, qSnap, { recursive: true });
  failRebuild = true;
  for (const file of added) {
    remove(q.cacheDir);
    fs.cpSync(qSnap, q.cacheDir, { recursive: true });
    damageFile(path.join(q.cacheDir, file));
    assert.equal((await q.build([qStep], qActions)).status.make, 'failed', `damaged ${file} triggered rebuild`);
    assert.deepEqual(
      added.filter((f) => fs.existsSync(path.join(q.cacheDir, f))),
      [],
      `damaged entry files removed after breaking ${file}`,
    );
  }
});

test('a result is not stored when a file changed during the run', async () => {
  const p = project({ 'src/a.txt': 'a1' });
  let during = () => {};
  const actions = {
    copy: act(({ root }) => write(root, 'gen/all.txt', listAll(path.join(root, 'src')).map((name) => read(root, `src/${name}`)).join(' '))),
    page: act(({ root }) => {
      during();
      write(root, 'dist/page.txt', `${read(root, 'gen/all.txt')} ${read(root, 'text/b.txt')} ${listAll(path.join(root, 'text')).length}`);
    }),
  };
  const steps: Step[] = [
    { name: 'copy', action: 'copy', inputs: ['src/'], outputs: ['gen/'] },
    { name: 'page', action: 'page', inputs: ['text/'], outputs: ['dist/'], after: ['copy'] },
  ];
  const changes: Record<string, [() => void, () => void]> = {
    'an input file': [() => p.put('text/b.txt', 'b2'), () => p.put('text/b.txt', 'b1')],
    'a new input file': [() => p.put('text/c.txt', 'c'), () => p.remove('text/c.txt')],
    'an output of the step before': [() => p.put('gen/all.txt', 'a2'), () => {}],
  };
  for (const [what, [change, undo]] of Object.entries(changes)) {
    remove(p.cacheDir);
    p.remove('gen', 'dist');
    p.put('text/b.txt', 'b1');
    during = change;
    assert.deepEqual((await p.build(steps, actions)).status, { copy: 'ran', page: 'ran' }, what);
    during = () => {};
    undo();
    await p.build(steps, actions);
    assert.equal(p.text('dist/page.txt'), 'a1 b1 1', what);
  }

  // An extra file or `!` path written to `deps` changing mid-run also prevents storing the result.
  const dp = project({ 'src.txt': 's', 'inc.txt': 'V1' });
  let mutateDep = true;
  const depActions = {
    build: act(({ root }) => {
      const seen = read(root, 'inc.txt');
      if (mutateDep) dp.put('inc.txt', 'V2');
      write(root, 'dist/out.txt', `built:${seen}`);
      write(root, 'gen/b.deps', 'inc.txt\n');
    }),
  };
  const depSteps: Step[] = [{ name: 'b', action: 'build', inputs: ['src.txt'], outputs: ['dist/out.txt'], deps: 'gen/b.deps' }];
  assert.equal((await dp.build(depSteps, depActions)).status.b, 'ran');
  assert.equal(dp.text('dist/out.txt'), 'built:V1');
  mutateDep = false;
  assert.equal((await dp.build(depSteps, depActions)).status.b, 'ran', 'mid-run deps file edit was not cached');
  assert.equal(dp.text('dist/out.txt'), 'built:V2');
  assert.equal((await dp.build(depSteps, depActions)).status.b, 'cached', 'clean deps run is cached');

  const ap = project({ 'src.txt': 's', 'opt.txt': 'here' });
  let removeOpt = true;
  const absActions = {
    build: act(({ root }) => {
      if (removeOpt) {
        ap.remove('opt.txt');
        write(root, 'dist/out.txt', 'mixed');
      } else {
        write(root, 'dist/out.txt', 'clean');
      }
      write(root, 'gen/b.deps', '!opt.txt\n');
    }),
  };
  const absSteps: Step[] = [{ name: 'b', action: 'build', inputs: ['src.txt'], outputs: ['dist/out.txt'], deps: 'gen/b.deps' }];
  assert.equal((await ap.build(absSteps, absActions)).status.b, 'ran');
  removeOpt = false;
  assert.equal((await ap.build(absSteps, absActions)).status.b, 'ran', 'mid-run !deps removal was not cached');
  assert.equal(ap.text('dist/out.txt'), 'clean');
  assert.equal((await ap.build(absSteps, absActions)).status.b, 'cached', 'clean !deps run is cached');
});

test('two folders can build at the same time and share a cache', async () => {
  const cacheDir = newFolder();
  const [one, two, three] = [1, 2, 3].map(() => project({ 'src/a.txt': 'text' }, cacheDir));
  let started = 0;
  const both = signal();
  const actions = {
    copy: act(async ({ root }) => {
      started += 1;
      if (started === 2) both.resolve();
      await soon(both.promise, 'a build of the other folder');
      for (let i = 0; i < 20; i += 1) write(root, `out/${i}.txt`, `${i} ${read(root, 'src/a.txt')}`);
    }),
  };
  const steps = [{ name: 'copy', action: 'copy', inputs: ['src/'], outputs: ['out/'] }];
  const results = await Promise.all([one, two].map((p) => p.build(steps, actions)));
  assert.deepEqual(results.map((r) => r.status), [{ copy: 'ran' }, { copy: 'ran' }]);
  assert.equal(Object.keys(one.tree('out')).length, 20);
  assert.deepEqual(two.tree('out'), one.tree('out'));
  assert.deepEqual((await three.build(steps, actions)).status, { copy: 'cached' });
  assert.deepEqual(three.tree('out'), one.tree('out'));

  // Separate OS processes sharing a cache concurrently keep entries intact and respect maxBytes.
  const repo = path.join(import.meta.dirname, '..');
  const indexUrl = pathToFileURL(path.join(repo, 'src/index.ts')).href;
  const mpShared = newFolder();
  const mpCap = newFolder();
  const barrier = newFolder();
  const procs = 4;
  const sharedRounds = 10;
  const capRounds = 20;
  const workerCode = `
    import fs from 'node:fs';
    import path from 'node:path';
    const [url, root, sharedCache, capCache, barrierDir, idStr, procsStr, sharedStr, capStr] = process.argv.slice(1);
    const id = Number(idStr);
    const procs = Number(procsStr);
    const sharedRounds = Number(sharedStr);
    const capRounds = Number(capStr);
    const { build } = await import(url);
    const syncBarrier = async (tag) => {
      const dir = path.join(barrierDir, tag);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, String(id)), '1');
      const deadline = Date.now() + 8000;
      while (fs.readdirSync(dir).length < procs) {
        if (Date.now() > deadline) throw new Error('barrier timeout: ' + tag);
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    const actions = {
      many: {
        version: 1,
        run({ root, settings }) {
          for (let i = 0; i < 10; i += 1) {
            const full = path.join(root, 'out', i + '.txt');
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, 'shared-' + settings.round + '-' + i + '-payload');
          }
        },
      },
      one: {
        version: 1,
        run({ root, settings }) {
          fs.writeFileSync(path.join(root, 'v.txt'), settings.data);
        },
      },
    };
    await syncBarrier('phase1');
    for (let i = 0; i < sharedRounds; i += 1) {
      fs.rmSync(path.join(root, 'out'), { recursive: true, force: true });
      const res = await build({
        root,
        cacheDir: sharedCache,
        config: { steps: [{ name: 's', action: 'many', outputs: ['out/'], settings: { round: i } }] },
        actions,
      });
      if (!res.ok) throw new Error('shared round failed: ' + i);
      for (let f = 0; f < 10; f += 1) {
        const got = fs.readFileSync(path.join(root, 'out', f + '.txt'), 'utf8');
        if (got !== 'shared-' + i + '-' + f + '-payload') throw new Error('corrupt shared output');
      }
    }
    await syncBarrier('phase2');
    for (let i = 0; i < capRounds; i += 1) {
      const data = ('p' + id + '-' + String(i).padStart(2, '0')).padEnd(20, 'x');
      const res = await build({
        root,
        cacheDir: capCache,
        config: { steps: [{ name: 'u', action: 'one', outputs: ['v.txt'], settings: { data } }] },
        actions,
        maxBytes: 100,
      });
      if (!res.ok) throw new Error('cap round failed: ' + i);
      if (fs.readFileSync(path.join(root, 'v.txt'), 'utf8') !== data) throw new Error('corrupt cap output');
    }
  `;
  const children: ReturnType<typeof spawn>[] = [];
  const workerResults = await Promise.allSettled(
    Array.from({ length: procs }, (_, id) => {
      const childRoot = newFolder();
      return new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--input-type=module', '-e', workerCode, indexUrl, childRoot, mpShared, mpCap, barrier, String(id), String(procs), String(sharedRounds), String(capRounds)],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        children.push(child);
        let err = '';
        child.stderr.on('data', (chunk) => { err += chunk; });
        child.stdout.on('data', (chunk) => { err += chunk; });
        const fail = (error: Error) => {
          for (const other of children) if (other !== child && other.exitCode === null) other.kill();
          reject(error);
        };
        child.on('error', fail);
        child.on('close', (code, sig) => (code === 0 ? resolve() : fail(new Error(`child ${id} exited ${code ?? sig}: ${err}`))));
      });
    }),
  );
  const firstFailure = workerResults.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (firstFailure) throw firstFailure.reason;

  const probeShared = project({}, mpShared);
  const probeActions = {
    many: act(({ root, settings }) => {
      for (let i = 0; i < 10; i += 1) write(root, `out/${i}.txt`, `shared-${settings.round}-${i}-payload`);
    }),
    one: act(({ root, settings }) => write(root, 'v.txt', settings.data)),
  };
  for (let i = 0; i < sharedRounds; i += 1) {
    probeShared.remove('out');
    const r = await probeShared.build([{ name: 's', action: 'many', outputs: ['out/'], settings: { round: i } }], probeActions);
    assert.equal(r.status.s, 'cached', `shared round ${i} intact in cache`);
    for (let f = 0; f < 10; f += 1) {
      assert.equal(probeShared.text(`out/${f}.txt`), `shared-${i}-${f}-payload`);
    }
  }

  const probeCap = project({}, mpCap);
  let cachedCount = 0;
  for (let id = 0; id < procs; id += 1) {
    let sawCached = false;
    for (let i = 0; i < capRounds; i += 1) {
      const data = `p${id}-${String(i).padStart(2, '0')}`.padEnd(20, 'x');
      probeCap.remove('v.txt');
      const r = await probeCap.build([{ name: 'u', action: 'one', outputs: ['v.txt'], settings: { data } }], probeActions);
      if (r.status.u === 'cached') {
        sawCached = true;
        cachedCount += 1;
        assert.equal(probeCap.text('v.txt'), data, `cached entry ${data} intact`);
      } else {
        assert.equal(sawCached, false, `worker ${id} newer entry ${i} was evicted before an older one`);
      }
    }
  }
  assert.equal(cachedCount, 5, 'concurrent maxBytes cache kept exact 5 valid 20-byte entries');
});

test('a failed step leaves no outputs and runs again', async () => {
  const p = project({ 'src.txt': 'v1' });
  let mood = 'fine';
  const actions = {
    make: act(({ root }) => {
      write(root, 'out/one.txt', `${read(root, 'src.txt')} ${mood}`);
      if (mood === 'forgets a file') return;
      write(root, 'two.txt', 'two');
      if (mood === 'throws') throw new Error('no luck today');
    }),
  };
  const steps = [{ name: 'make', action: 'make', inputs: ['src.txt'], outputs: ['out/', 'two.txt'] }];
  assert.equal((await p.build(steps, actions)).ok, true);
  const right = p.tree('out', 'two.txt');

  for (const bad of ['throws', 'forgets a file']) {
    p.put('src.txt', `v2 ${bad}`);
    mood = bad;
    const failed = await p.build(steps, actions);
    assert.equal(failed.ok, false, bad);
    assert.deepEqual(failed.status, { make: 'failed' }, bad);
    if (bad === 'throws') assert.match(failed.steps[0].error ?? '', /no luck today/);
    assert.deepEqual(p.tree('out', 'two.txt'), {}, bad);
    mood = 'fine';
    assert.deepEqual((await p.build(steps, actions)).status, { make: 'ran' }, bad);
    assert.equal(p.text('out/one.txt'), `v2 ${bad} fine`);
  }

  p.remove('src.txt');
  assert.deepEqual((await p.build(steps, actions)).status, { make: 'failed' }, 'no input');
  assert.deepEqual(p.tree('out', 'two.txt'), {}, 'no input');
  p.put('src.txt', 'v1');
  assert.deepEqual((await p.build(steps, actions)).status, { make: 'cached' });
  assert.deepEqual(p.tree('out', 'two.txt'), right);

  // Missing input folder fails (not treated as empty), deps file is removed on missing-input failure,
  // and wrong output kinds (folder at file output, file at folder output) also fail and leave nothing behind.
  const q = project({ 'dir/a.txt': 'a', 'one.txt': '1' });
  let qMode: 'ok' | 'dir-at-file' | 'file-at-dir' = 'ok';
  const qActions = {
    make: act(({ root }) => {
      if (qMode === 'dir-at-file') {
        fs.mkdirSync(path.join(root, 'out'), { recursive: true });
        fs.mkdirSync(path.join(root, 'two.txt'), { recursive: true });
      } else if (qMode === 'file-at-dir') {
        write(root, 'out', 'not-a-folder');
        write(root, 'two.txt', 'two');
      } else {
        write(root, 'out/f.txt', 'f');
        write(root, 'two.txt', 'two');
      }
      write(root, 'gen/q.deps', 'one.txt\n');
    }),
  };
  const qSteps: Step[] = [{ name: 'make', action: 'make', inputs: ['dir/', 'one.txt'], outputs: ['out/', 'two.txt'], deps: 'gen/q.deps' }];
  assert.equal((await q.build(qSteps, qActions)).ok, true);

  q.remove('one.txt');
  assert.equal((await q.build(qSteps, qActions)).status.make, 'failed', 'missing input file');
  assert.equal(fs.existsSync(q.full('gen/q.deps')), false, 'deps removed on missing input file');

  q.put('one.txt', '1');
  q.put('gen/q.deps', 'one.txt\n');
  q.remove('dir');
  assert.equal((await q.build(qSteps, qActions)).status.make, 'failed', 'missing input folder fails');
  assert.deepEqual(q.tree('out', 'two.txt'), {}, 'outputs removed on missing input folder');
  assert.equal(fs.existsSync(q.full('gen/q.deps')), false, 'deps removed on missing input folder');

  for (const bad of ['dir-at-file', 'file-at-dir'] as const) {
    q.put('dir/a.txt', `v-${bad}`);
    qMode = bad;
    const res = await q.build(qSteps, qActions);
    assert.equal(res.status.make, 'failed', bad);
    assert.equal(fs.lstatSync(q.full('out'), { throwIfNoEntry: false }), undefined, `${bad}: out removed`);
    assert.equal(fs.lstatSync(q.full('two.txt'), { throwIfNoEntry: false }), undefined, `${bad}: two.txt removed`);
    assert.equal(fs.existsSync(q.full('gen/q.deps')), false, `${bad}: deps removed`);
  }
});

test('only the steps after a failed one are skipped, and their outputs are removed', async () => {
  const p = project({ 'src.txt': 'v1', 'other.txt': 'o1' });
  let broken = false;
  let failing = signal();
  const actions = {
    first: act(({ root }) => {
      failing.resolve();
      if (broken) throw new Error('broken');
      write(root, 'gen/first.txt', 'first');
    }),
    copy: act(({ root, settings }) => write(root, settings.to, `${settings.to} ${read(root, settings.from)}`)),
    other: act(async ({ root }) => {
      await soon(failing.promise, 'the start of the first step');
      await letOthersRun();
      write(root, 'dist/other.txt', read(root, 'other.txt'));
    }),
  };
  const steps: Step[] = [
    { name: 'last', action: 'copy', outputs: ['dist/last.txt'], after: ['middle'], settings: { from: 'dist/middle.txt', to: 'dist/last.txt' } },
    { name: 'middle', action: 'copy', outputs: ['dist/middle.txt'], after: ['first'], settings: { from: 'gen/first.txt', to: 'dist/middle.txt' } },
    { name: 'first', action: 'first', inputs: ['src.txt'], outputs: ['gen/first.txt'] },
    { name: 'other', action: 'other', inputs: ['other.txt'], outputs: ['dist/other.txt'] },
  ];
  await p.build(steps, actions);
  const right = p.tree('dist', 'gen');

  p.put('src.txt', 'v2');
  p.put('other.txt', 'o2');
  broken = true;
  failing = signal();
  const failed = await p.build(steps, actions);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.steps.map((s) => [s.name, s.status]), [['last', 'skipped'], ['middle', 'skipped'], ['first', 'failed'], ['other', 'ran']]);
  assert.deepEqual(p.tree('dist', 'gen'), { 'dist/other.txt': '- o2' });

  broken = false;
  const fixed = await p.build(steps, actions);
  assert.deepEqual(fixed.status, { last: 'cached', middle: 'cached', first: 'ran', other: 'cached' });
  assert.deepEqual(p.tree('dist', 'gen'), { ...right, 'dist/other.txt': '- o2' });
});

test('steps start as soon as they can, from the top, and never too many at once', async () => {
  const p = project();
  const step = (name: string, after: string[] = []): Step => ({ name, action: 'work', after, settings: { name } });
  const order: string[] = [];
  const work = act(({ settings }) => void order.push(settings.name));
  await p.build([step('late', ['first']), step('first'), step('second'), step('third')], { work }, { jobs: 1 });
  assert.deepEqual(order, ['first', 'late', 'second', 'third']);

  let running = 0;
  let most = 0;
  const nextStarted = signal();
  const wait = act(async ({ settings }) => {
    running += 1;
    most = Math.max(most, running);
    if (settings.name === 'next') nextStarted.resolve();
    if (settings.name === 'slow') await soon(nextStarted.promise, 'the start of the step after the quick one');
    else await letOthersRun();
    running -= 1;
  }, 2);
  const names = ['slow', 'quick', 'next', 'more', 'even more'];
  const result = await p.build(names.map((name) => step(name, name === 'next' ? ['quick'] : [])), { work: wait }, { jobs: 2 });
  assert.deepEqual(result.steps.map((s) => [s.name, s.status]), names.map((name) => [name, 'ran']));
  assert.equal(most, 2);
});

test('builds of one folder run one after another', async () => {
  const p = project({ 'src.txt': 'one' });
  let running = 0;
  let mixed = false;
  const started = signal();
  const gate = signal();
  const actions = {
    copy: act(async ({ root }) => {
      running += 1;
      mixed ||= running > 1;
      started.resolve();
      await gate.promise;
      write(root, 'out.txt', read(root, 'src.txt'));
      running -= 1;
      if (read(root, 'src.txt') === 'bad') throw new Error('bad text');
    }),
  };
  const steps = [{ name: 'copy', action: 'copy', inputs: ['src.txt'], outputs: ['out.txt'] }];
  const first = p.build(steps, actions);
  await soon(started.promise, 'the first run');
  p.put('src.txt', 'two');
  const second = p.build(steps, actions);
  await letOthersRun();
  gate.resolve();
  await first;
  assert.deepEqual((await second).status, { copy: 'ran' });
  assert.equal(mixed, false);
  assert.equal(p.text('out.txt'), 'two');

  // A build that fails and one that is refused do not hold up the ones after them.
  p.put('src.txt', 'bad');
  const failing = p.build(steps, actions);
  const refused = p.build([{ name: 'copy', action: 'none' }], actions);
  const last = p.build([{ name: 'other', action: 'other', outputs: ['other.txt'] }], { other: act(({ root }) => write(root, 'other.txt', 'done')) });
  await assert.rejects(refused, ConfigError);
  assert.equal((await failing).ok, false);
  assert.equal((await last).ok, true);
  assert.equal(p.text('other.txt'), 'done');

  // Multiple queued runnable builds start strictly in FIFO call order.
  const qStarted = signal();
  const qGate = signal();
  const qOrder: string[] = [];
  const qActions = {
    first: act(async () => {
      qOrder.push('first');
      qStarted.resolve();
      await soon(qGate.promise, 'first release');
    }),
    record: act(({ settings }) => void qOrder.push(settings.label)),
  };
  const qb1 = p.build([{ name: 'f', action: 'first', cache: false }], qActions);
  await soon(qStarted.promise, 'first queued test start');
  const qb2 = p.build([{ name: 's', action: 'record', cache: false, settings: { label: 'second' } }], qActions);
  const qb3 = p.build([{ name: 't', action: 'record', cache: false, settings: { label: 'third' } }], qActions);
  qGate.resolve();
  await Promise.all([qb1, qb2, qb3]);
  assert.deepEqual(qOrder, ['first', 'second', 'third'], 'queued builds run in call order');
});

const codes = (steps: Step[]) => checkConfig({ steps }, { work: act(() => {}) }).map(({ step, code }) => `${step} ${code}`).sort();

test('all mistakes are reported, and nothing is run or changed', async () => {
  const p = project({ 'src/a.txt': 'a', 'out/a.txt': 'old' });
  let runs = 0;
  const actions = { work: act(() => void (runs += 1)) };
  const steps = [
    { name: 'a', action: 'work', input: ['src/'], outputs: ['out/a.txt'], ouput: 'x' },
    { name: 'b', action: 'wrok', after: ['gone', 'a', 'lost'], outputs: ['out/b.txt'] },
    { name: 'a', action: 'work', outputs: ['../c.txt', '/tmp/c.txt'] },
    { name: 'd', action: 'work', inputs: ['src/'], outputs: ['out/d.txt'], cache: false },
  ] as Step[];
  const expected = ['a bad-path', 'a name-taken', 'a unknown-field', 'b unknown-action', 'b unknown-step'];
  assert.deepEqual(codes(steps), expected);
  await assert.rejects(p.build(steps, actions), (error) => {
    assert.ok(error instanceof ConfigError);
    assert.deepEqual(error.problems.map(({ step, code }) => `${step} ${code}`).sort(), expected);
    return true;
  });
  assert.equal(runs, 0);
  assert.deepEqual(p.tree('src', 'out'), { 'src/a.txt': '- a', 'out/a.txt': '- old' });

  for (const bad of ['../x', 'a/../../x', '/x', '.', './', 'a/..']) {
    assert.deepEqual(codes([{ name: 's', action: 'work', outputs: [bad] }]), ['s bad-path'], bad);
    assert.deepEqual(codes([{ name: 's', action: 'work', inputs: [bad] }]), ['s bad-path'], bad);
  }
  for (const fine of ['a/../x', './x', 'a..b/x..', '.x']) {
    assert.deepEqual(codes([{ name: 's', action: 'work', outputs: [fine] }]), [], fine);
  }
});

test('only the steps inside a loop are reported as a loop', () => {
  const step = (name: string, ...after: string[]): Step => ({ name, action: 'work', after });
  const steps = [step('e', 'd'), step('a', 'c'), step('b', 'a'), step('c', 'b', 'g'), step('d', 'c'), step('f', 'f'), step('g')];
  assert.deepEqual(codes(steps), ['a loop', 'b loop', 'c loop', 'f loop']);
});

test('overlapping paths are found, however they are written', () => {
  const step = (name: string, inputs: string[], outputs: string[], after: string[] = []): Step => ({ name, action: 'work', inputs, outputs, after });
  const outputs = (one: string, two: string) => codes([step('one', [], [one]), step('two', [], [two])]);
  for (const [one, two] of [['dist/a.css', './dist/a.css'], ['dist/', 'dist/docs/a.html'], ['dist/docs/a.html', 'dist/'], ['dist/docs/', 'dist/old/../docs/']]) {
    assert.deepEqual(outputs(one, two), ['two output-taken'], `${one} ${two}`);
  }
  for (const [one, two] of [['dist/docs/', 'dist/docs-old/'], ['dist/a', 'dist/a.css'], ['a/dist/', 'dist/']]) {
    assert.deepEqual(outputs(one, two), [], `${one} ${two}`);
  }

  assert.deepEqual(codes([step('one', ['dist/'], ['dist/list.json'])]), ['one own-output']);
  assert.deepEqual(codes([step('one', ['./gen/'], ['one.txt']), step('two', [], ['gen/menu.html'])]), ['one missing-after']);
  assert.deepEqual(codes([step('one', [], ['gen/']), step('two', ['gen/x/a.txt'], ['two.txt'])]), ['two missing-after']);
  assert.deepEqual(
    codes([step('one', ['gen/menu.html'], ['one.txt'], ['two']), step('two', [], ['two.txt'], ['three']), step('three', ['gen/menu'], ['gen/menu.html'])]),
    [],
  );
});

/** A copy of the handbook with its own config and actions. */
function handbook() {
  const repo = path.join(import.meta.dirname, '..');
  const p = project();
  for (const name of ['content', 'templates', 'theme']) fs.cpSync(path.join(repo, name), p.full(name), { recursive: true });
  const { steps } = JSON.parse(fs.readFileSync(path.join(repo, 'build.json'), 'utf8')) as { steps: Step[] };
  return { ...p, build: (env: Record<string, string> = {}) => p.build(steps, handbookActions, { env }) };
}

test('the handbook builds, and only what has to runs again', async () => {
  const h = handbook();
  assert.deepEqual((await h.build()).status, { menu: 'ran', pages: 'ran', styles: 'ran', manifest: 'ran' });
  assert.deepEqual(Object.keys(h.tree('dist')), ['dist/manifest.json', 'dist/pages/start.html', 'dist/pages/tools.html', 'dist/styles.css']);
  assert.match(h.text('dist/pages/start.html') ?? '', /<h2>Handbook<\/h2>[^]*<h1>Getting started<\/h1>/);
  assert.deepEqual((await h.build()).status, { menu: 'cached', pages: 'cached', styles: 'cached', manifest: 'cached' });
  h.put('theme/base.css', 'body { color: $accent; }\n');
  const { menu, pages, styles } = (await h.build()).status;
  assert.deepEqual([menu, pages, styles], ['cached', 'cached', 'ran'], 'other theme');
  h.remove('content/tools.md');
  const next = (await h.build()).status;
  assert.deepEqual([next.menu, next.pages, next.styles], ['ran', 'ran', 'cached'], 'one page less');
  assert.equal(h.text('dist/pages/tools.html'), null);
});

test('everything the style sheet is made from counts', async () => {
  const h = handbook();
  await h.build();
  assert.match(h.text('dist/styles.css') ?? '', /-webkit-user-select/);
  h.put('theme/.browserslistrc', 'chrome 120\nfirefox 121\n');
  await h.build();
  assert.doesNotMatch(h.text('dist/styles.css') ?? '', /-webkit-user-select/);
  h.put('theme/print.css', '@media print { nav { display: none; } }\n');
  await h.build();
  assert.match(h.text('dist/styles.css') ?? '', /@media print/);
});

test('the address of the site reaches the pages', async () => {
  const h = handbook();
  for (const [env, address] of [[{}, 'http://localhost:8080'], [{ SITE_URL: 'https://handbook.example.com' }, 'https://handbook.example.com']] as const) {
    assert.equal((await h.build(env)).ok, true);
    assert.ok(h.text('dist/pages/start.html')?.includes(`href="${address}/pages/start.html"`), address);
  }
});

test('the checksums belong to the files next to them', async () => {
  const h = handbook();
  const sums = () => JSON.parse(h.text('dist/manifest.json') ?? '{}');
  const real = () =>
    Object.fromEntries(['dist/pages/start.html', 'dist/pages/tools.html', 'dist/styles.css'].map((file) => [file, createHash('sha256').update(h.text(file) ?? '').digest('hex')]));
  await h.build();
  assert.deepEqual(sums(), real());
  h.put('theme/base.css', 'body { color: $accent; }\n');
  await h.build();
  assert.deepEqual(sums(), real());
  h.put('content/start.md', '# Welcome\n\nHello.\n');
  await h.build();
  assert.deepEqual(sums(), real());
});

/** Sets the same modification time on every file inside a folder. */
function freezeMtimes(folder: string, seconds = 1000): void {
  for (const file of listAll(folder)) {
    fs.utimesSync(path.join(folder, file), seconds, seconds);
  }
}

/** Runs `fn` with `Date`, `performance.now`, `process.hrtime` and `process.hrtime.bigint` pinned to a controllable clock. */
async function withControlledClock<T>(startMs: number, fn: (setClock: (ms: number) => void) => Promise<T>): Promise<T> {
  let nowMs = startMs;
  mock.timers.enable({ apis: ['Date'], now: nowMs });
  const origPerfDesc = Object.getOwnPropertyDescriptor(globalThis.performance, 'now');
  const origHrtime = process.hrtime;
  const fakeHrtime = Object.assign(
    (prev?: [number, number]): [number, number] => {
      const sec = Math.floor(nowMs / 1000);
      const ns = (nowMs % 1000) * 1_000_000;
      if (!prev) return [sec, ns];
      let ds = sec - prev[0];
      let dns = ns - prev[1];
      if (dns < 0) {
        ds -= 1;
        dns += 1_000_000_000;
      }
      return [ds, dns];
    },
    { bigint: () => BigInt(Math.trunc(nowMs)) * 1_000_000n },
  );
  Object.defineProperty(globalThis.performance, 'now', { value: () => nowMs, configurable: true, writable: true });
  process.hrtime = fakeHrtime;
  try {
    return await fn((ms: number) => {
      nowMs = ms;
      mock.timers.setTime(ms);
    });
  } finally {
    if (origPerfDesc) Object.defineProperty(globalThis.performance, 'now', origPerfDesc);
    else delete (globalThis.performance as { now?: unknown }).now;
    process.hrtime = origHrtime;
    mock.timers.reset();
  }
}

test('extra inputs in deps are checked and each variant stays cached', async () => {
  const p = project({
    'src/main.txt': 'entry',
    'src/base.txt': 'b1',
    'partials/a.txt': 'v1',
    'partials/only-v1.txt': 'one',
    'partials/.flags': 'f1',
  });
  let depsFile = 'gen/page.deps';
  const actions = {
    base: act(({ root }) => write(root, 'gen/base.txt', read(root, 'src/base.txt'))),
    mid: act(({ root }) => write(root, 'gen/mid.txt', read(root, 'gen/base.txt'))),
    page: act(({ root }) => {
      const a = read(root, 'partials/a.txt');
      const flags = read(root, 'partials/.flags');
      const baseText = read(root, 'gen/base.txt');
      const lines = ['', './partials/a.txt', 'partials/a.txt', 'partials/.flags', 'gen/base.txt', '  '];
      let body = `${a}|${flags}|${baseText}`;
      if (a === 'v1') {
        body += `|${read(root, 'partials/only-v1.txt')}`;
        lines.push('partials/only-v1.txt');
      }
      write(root, 'dist/page.txt', body);
      write(root, depsFile, `${lines.join('\r\n')}\n`);
    }),
    afterPage: act(({ root }) => write(root, 'dist/wrap.txt', `wrap:${read(root, 'dist/page.txt')}`)),
  };
  const makeSteps = (deps = depsFile): Step[] => [
    { name: 'base', action: 'base', inputs: ['src/base.txt'], outputs: ['gen/base.txt'] },
    { name: 'mid', action: 'mid', outputs: ['gen/mid.txt'], after: ['base'] },
    { name: 'page', action: 'page', inputs: ['src/main.txt'], outputs: ['dist/page.txt'], after: ['mid'], deps },
    { name: 'afterPage', action: 'afterPage', outputs: ['dist/wrap.txt'], after: ['page'] },
  ];

  assert.deepEqual((await p.build(makeSteps(), actions)).status, { base: 'ran', mid: 'ran', page: 'ran', afterPage: 'ran' });
  assert.equal(p.text('dist/page.txt'), 'v1|f1|b1|one');

  // Removing or editing the deps file on disk does not cause a rebuild, nor affect later steps.
  p.remove('gen/page.deps');
  assert.equal((await p.build(makeSteps(), actions)).status.page, 'cached', 'still cached without deps file');
  p.put('gen/page.deps', 'stale');
  assert.equal((await p.build(makeSteps(), actions)).status.afterPage, 'cached', 'deps file is not an input of later steps');
  p.remove('gen/page.deps');

  // Changing the dotfile or the execute bit of an extra input triggers a rebuild.
  p.put('partials/.flags', 'f2');
  assert.equal((await p.build(makeSteps(), actions)).status.page, 'ran', 'dotfile changed');
  assert.equal(p.text('dist/page.txt'), 'v1|f2|b1|one');
  fs.chmodSync(p.full('partials/a.txt'), 0o755);
  assert.equal((await p.build(makeSteps(), actions)).status.page, 'ran', 'execute permission changed');
  fs.chmodSync(p.full('partials/a.txt'), 0o644);
  assert.equal((await p.build(makeSteps(), actions)).status.page, 'cached', 'previous execute permission stays cached');

  // Switching to v2 drops partials/only-v1.txt; changing only-v1.txt while on v2 stays cached.
  p.put('partials/a.txt', 'v2');
  assert.equal((await p.build(makeSteps(), actions)).status.page, 'ran', 'switched to v2');
  assert.equal(p.text('dist/page.txt'), 'v2|f2|b1');
  p.put('partials/only-v1.txt', 'two');
  assert.equal((await p.build(makeSteps(), actions)).status.page, 'cached', 'unused extra file changed');

  // Switching back to v1 with the original only-v1.txt hits the cached variant.
  p.put('partials/a.txt', 'v1');
  p.put('partials/only-v1.txt', 'one');
  assert.equal((await p.build(makeSteps(), actions)).status.page, 'cached', 'switched back to v1 variant');
  assert.equal(p.text('dist/page.txt'), 'v1|f2|b1|one');

  // Switching back to v1 with the modified only-v1.txt misses and rebuilds.
  p.put('partials/only-v1.txt', 'two');
  assert.equal((await p.build(makeSteps(), actions)).status.page, 'ran', 'v1 with modified only-v1.txt');
  assert.equal(p.text('dist/page.txt'), 'v1|f2|b1|two');

  // Deleting an extra input invalidates the cached variant.
  p.remove('partials/only-v1.txt');
  p.put('partials/a.txt', 'v2');
  assert.equal((await p.build(makeSteps(), actions)).status.page, 'cached', 'v2 still matches without only-v1.txt');

  // Changing the deps path in build.json counts as a change.
  depsFile = 'gen/page2.deps';
  assert.equal((await p.build(makeSteps(depsFile), actions)).status.page, 'ran', 'deps path changed');
});

test('a missing or bad deps file fails the step and leaves nothing behind', async () => {
  const p = project({ 'src/up.txt': 'u1', 'src/a.txt': 'a', 'partials/ok.txt': 'ok' });
  const outside = path.join(newFolder(), 'outside.txt');
  fs.writeFileSync(outside, 'secret');
  let mode: 'ok' | 'missing-file' | 'folder-deps' | 'content' = 'ok';
  let depsText = 'partials/ok.txt\n';
  let failUp = false;
  const actions = {
    up: act(({ root }) => {
      if (failUp) throw new Error('up failed');
      write(root, 'gen/up.txt', 'up');
    }),
    other: act(({ root }) => {
      write(root, 'gen/other.txt', 'other');
      fs.mkdirSync(path.join(root, 'gen/other-dir'), { recursive: true });
    }),
    work: act(({ root }) => {
      write(root, 'dist/out/file.txt', read(root, 'src/a.txt'));
      if (mode === 'missing-file') return;
      if (mode === 'folder-deps') {
        fs.mkdirSync(path.join(root, 'gen/work.deps'), { recursive: true });
        return;
      }
      write(root, 'gen/work.deps', depsText);
    }),
  };
  const steps = (cache?: boolean): Step[] => [
    { name: 'up', action: 'up', inputs: ['src/up.txt'], outputs: ['gen/up.txt'] },
    { name: 'other', action: 'other', outputs: ['gen/other.txt', 'gen/other-dir/'] },
    { name: 'work', action: 'work', inputs: ['src/a.txt'], outputs: ['dist/out/'], after: ['up'], deps: 'gen/work.deps', ...(cache === false ? { cache: false } : {}) },
  ];

  // Initial good build leaves gen/work.deps on disk.
  assert.equal((await p.build(steps(), actions)).ok, true);
  assert.equal(p.text('gen/work.deps'), 'partials/ok.txt\n');

  const badCases: [string, 'missing-file' | 'folder-deps' | 'content', string][] = [
    ['stale deps not reused when missing', 'missing-file', ''],
    ['deps path is a folder', 'folder-deps', ''],
    ['missing extra file', 'content', 'partials/nope.txt\n'],
    ['folder with slash', 'content', 'partials/\n'],
    ['folder without slash', 'content', 'partials\n'],
    ['absolute path', 'content', `${outside}\n`],
    ['escapes root', 'content', '../outside.txt\n'],
    ['project root', 'content', '.\n'],
    ['own output file', 'content', 'dist/out/file.txt\n'],
    ['output of step not in after', 'content', 'gen/other.txt\n'],
  ];

  for (const [label, nextMode, text] of badCases) {
    // Re-establish a valid deps file before each case.
    p.put('src/a.txt', 'a');
    mode = 'ok';
    depsText = 'partials/ok.txt\n';
    assert.equal((await p.build(steps(), actions)).ok, true);
    p.put('gen/work.deps', 'partials/ok.txt\n');

    p.put('src/a.txt', `bad-${label}`);
    mode = nextMode;
    depsText = text;
    const res = await p.build(steps(), actions);
    assert.equal(res.ok, false, label);
    assert.equal(res.status.work, 'failed', label);
    assert.deepEqual(p.tree('dist/out'), {}, `${label}: outputs removed`);
    assert.equal(fs.existsSync(p.full('gen/work.deps')), false, `${label}: deps removed`);

    // Also verify nothing was cached for this failed input.
    mode = 'ok';
    depsText = 'partials/ok.txt\n';
    assert.equal((await p.build(steps(), actions)).status.work, 'ran', `${label}: not cached`);
  }

  // Even when cache is false, missing or bad deps still fails the step.
  p.put('gen/work.deps', 'partials/ok.txt\n');
  mode = 'content';
  depsText = 'gen/other.txt\n';
  const uncached = await p.build(steps(false), actions);
  assert.equal(uncached.status.work, 'failed', 'cache: false still validates deps');
  assert.deepEqual(p.tree('dist/out'), {});
  assert.equal(fs.existsSync(p.full('gen/work.deps')), false);

  // When skipped because an earlier step failed, the deps file is removed too.
  mode = 'ok';
  depsText = 'partials/ok.txt\n';
  await p.build(steps(), actions);
  p.put('gen/work.deps', 'partials/ok.txt\n');
  failUp = true;
  p.put('src/up.txt', 'u2');
  const skipped = await p.build(steps(), actions);
  assert.equal(skipped.status.work, 'skipped');
  assert.deepEqual(p.tree('dist/out'), {});
  assert.equal(fs.existsSync(p.full('gen/work.deps')), false);

  // Config validation for deps.
  const cfg = (list: Step[]) => checkConfig({ steps: list }, { work: act(() => {}) }).map((m) => `${m.step} ${m.code}`).sort();
  for (const bad of ['gen/', '', '.', '../a.d', '/tmp/a.d']) {
    assert.deepEqual(cfg([{ name: 'a', action: 'work', deps: bad }]), ['a bad-path'], `config bad deps ${bad}`);
  }
  assert.deepEqual(cfg([{ name: 'a', action: 'work', inputs: ['gen/'], deps: 'gen/a.d' }]), ['a own-output']);
  assert.deepEqual(cfg([{ name: 'a', action: 'work', outputs: ['gen/a.d'], deps: './gen/a.d' }]), ['a own-output']);
  assert.deepEqual(cfg([{ name: 'a', action: 'work', deps: 'gen/a.d' }, { name: 'b', action: 'work', deps: './gen/a.d' }]), ['b output-taken']);
  assert.deepEqual(cfg([{ name: 'a', action: 'work', outputs: ['gen/'] }, { name: 'b', action: 'work', deps: 'gen/b.d' }]), ['b output-taken']);
  assert.deepEqual(cfg([{ name: 'a', action: 'work', deps: 'gen/a.d' }, { name: 'b', action: 'work', outputs: ['gen/'] }]), ['b output-taken']);
});

test('two variants of deps survive concurrent builds and a damaged sibling', async () => {
  const cacheDir = newFolder();
  const one = project({ 'src.txt': 'same', 'extra.txt': 'variant-one' }, cacheDir);
  const two = project({ 'src.txt': 'same', 'extra.txt': 'variant-two' }, cacheDir);
  const three = project({ 'src.txt': 'same', 'extra.txt': 'variant-one' }, cacheDir);
  let started = 0;
  const both = signal();
  const actions = {
    make: act(async ({ root }) => {
      started += 1;
      if (started === 2) both.resolve();
      if (started <= 2) await soon(both.promise, 'both variants to run together');
      write(root, 'out.txt', `output-${read(root, 'extra.txt')}-123456`);
      write(root, 'gen/make.deps', 'extra.txt\n');
    }),
  };
  const steps: Step[] = [{ name: 'make', action: 'make', inputs: ['src.txt'], outputs: ['out.txt'], deps: 'gen/make.deps' }];
  const bothRes = await Promise.all([one.build(steps, actions), two.build(steps, actions)]);
  assert.deepEqual(bothRes.map((r) => r.status), [{ make: 'ran' }, { make: 'ran' }]);

  assert.equal((await three.build(steps, actions)).status.make, 'cached', 'variant one survived');
  assert.equal(three.text('out.txt'), 'output-variant-one-123456');
  three.put('extra.txt', 'variant-two');
  assert.equal((await three.build(steps, actions)).status.make, 'cached', 'variant two survived');
  assert.equal(three.text('out.txt'), 'output-variant-two-123456');

  // Now isolate the files added by each variant and damage them; the sibling variant must stay usable.
  const isoCache = newFolder();
  const p = project({ 'src.txt': 'same', 'extra.txt': 'variant-one' }, isoCache);
  const simple = {
    seed: act(({ root }) => write(root, 'seed.txt', '')),
    make: act(({ root }) => {
      write(root, 'out.txt', `output-${read(root, 'extra.txt')}-123456`);
      write(root, 'gen/make.deps', 'extra.txt\n');
    }),
  };
  await p.build([{ name: 'seed', action: 'seed', outputs: ['seed.txt'] }], simple);
  const beforeV1 = new Set(listAll(isoCache));
  await p.build(steps, simple);
  const v1Added = addedCacheFiles(isoCache, beforeV1);
  const afterV1 = new Set(listAll(isoCache));
  p.put('extra.txt', 'variant-two');
  await p.build(steps, simple);
  const v2Added = addedCacheFiles(isoCache, afterV1);
  assert.ok(v1Added.length > 0 && v2Added.length > 0, 'each variant has its own cache files');
  const snap = newFolder();
  fs.cpSync(isoCache, snap, { recursive: true });

  for (const [damaged, intact, files] of [['variant-one', 'variant-two', v1Added], ['variant-two', 'variant-one', v2Added]] as const) {
    for (const file of files) {
      remove(isoCache);
      fs.cpSync(snap, isoCache, { recursive: true });
      damageFile(path.join(isoCache, file));

      p.remove('out.txt');
      p.put('extra.txt', intact);
      assert.equal((await p.build(steps, simple)).status.make, 'cached', `${intact} intact when ${file} is damaged`);
      assert.equal(p.text('out.txt'), `output-${intact}-123456`);

      p.remove('out.txt');
      p.put('extra.txt', damaged);
      assert.equal((await p.build(steps, simple)).status.make, 'ran', `damaged ${damaged} rebuilt for ${file}`);
      assert.equal(p.text('out.txt'), `output-${damaged}-123456`);
      p.remove('out.txt');
      assert.equal((await p.build(steps, simple)).status.make, 'cached', `${damaged} repaired after ${file}`);
    }
  }
});

test('maxBytes drops the least recently used results without relying on the clock', async () => {
  const actions = {
    emit: act(({ root, settings }) => {
      for (const [file, text] of Object.entries(settings.files as Record<string, string>)) write(root, file, text);
    }),
  };
  const step = (name: string, files: Record<string, string>): Step => ({
    name,
    action: 'emit',
    outputs: Object.keys(files),
    settings: { files },
  });

  // Exact UTF-8 byte counting (40 UTF-8 bytes + 10 ASCII bytes = 50, not 30 JS chars) and no metadata bytes.
  const utf8 = project();
  const sA = step('a', { 'a1.txt': 'é'.repeat(20), 'a2.txt': '0123456789' });
  const sB = step('b', { 'b.txt': 'x'.repeat(50) });
  await utf8.build([sA], actions, { maxBytes: 100 });
  await utf8.build([sB], actions, { maxBytes: 100 });
  assert.equal((await utf8.build([sA], actions, { maxBytes: 100 })).status.a, 'cached', 'exact 100 UTF-8 bytes fit');
  assert.equal((await utf8.build([sB], actions, { maxBytes: 100 })).status.b, 'cached');

  // Identical file bytes in distinct results are counted separately.
  const dup = project();
  const d1 = step('d1', { 'd1.txt': 'x'.repeat(50) });
  const d2 = step('d2', { 'd2.txt': 'x'.repeat(50) });
  const d3 = step('d3', { 'd3.txt': 'x'.repeat(50) });
  await dup.build([d1], actions, { maxBytes: 100 });
  await dup.build([d2], actions, { maxBytes: 100 });
  await dup.build([d3], actions, { maxBytes: 100 });
  assert.equal((await dup.build([d2], actions)).status.d2, 'cached');
  assert.equal((await dup.build([d3], actions)).status.d3, 'cached');
  assert.equal((await dup.build([d1], actions)).status.d1, 'ran', 'duplicate bytes still count per result');

  // LRU order with frozen clocks (Date, performance.now, hrtime), equalized mtimes, no maxBytes during initial writes, and copied cache dir.
  await withControlledClock(1_700_000_000_000, async (setClock) => {
    for (const [first, second, third] of [['a', 'b', 'c'], ['z', 'm', 'k']] as const) {
      setClock(1_700_000_000_000);
      const p = project();
      const s1 = step(first, { [`${first}.txt`]: first.repeat(50) });
      const s2 = step(second, { [`${second}.txt`]: second.repeat(50) });
      const s3 = step(third, { [`${third}.txt`]: third.repeat(50) });
      await p.build([s1], actions);
      freezeMtimes(p.cacheDir);
      await p.build([s2], actions);
      freezeMtimes(p.cacheDir);
      assert.equal((await p.build([s1], actions)).status[first], 'cached', `${first} hit`);
      freezeMtimes(p.cacheDir);

      const copy = newFolder();
      fs.cpSync(p.cacheDir, copy, { recursive: true });
      freezeMtimes(copy);
      const q = project({}, copy);
      await q.build([s3], actions, { maxBytes: 100 });
      assert.equal((await q.build([s1], actions)).status[first], 'cached', `${first} kept as MRU`);
      assert.equal((await q.build([s3], actions)).status[third], 'cached', `${third} kept`);
      assert.equal((await q.build([s2], actions)).status[second], 'ran', `${second} evicted as LRU`);
    }

    // A backward clock jump does not invert LRU order.
    const back = project();
    const b1 = step('b1', { 'b1.txt': '1'.repeat(50) });
    const b2 = step('b2', { 'b2.txt': '2'.repeat(50) });
    const b3 = step('b3', { 'b3.txt': '3'.repeat(50) });
    setClock(1_700_000_100_000);
    await back.build([b1], actions);
    setClock(1_700_000_200_000);
    await back.build([b2], actions);
    setClock(1_600_000_000_000);
    assert.equal((await back.build([b1], actions)).status.b1, 'cached', 'b1 hit after backward jump');
    freezeMtimes(back.cacheDir);
    await back.build([b3], actions, { maxBytes: 100 });
    assert.equal((await back.build([b1], actions)).status.b1, 'cached', 'b1 kept after backward jump');
    assert.equal((await back.build([b3], actions)).status.b3, 'cached', 'b3 kept after backward jump');
    assert.equal((await back.build([b2], actions)).status.b2, 'ran', 'b2 evicted after backward jump');
  });

  // LRU order persists across separate Node processes with frozen and backward-jumping clocks.
  const repo = path.join(import.meta.dirname, '..');
  const indexUrl = pathToFileURL(path.join(repo, 'src/index.ts')).href;
  const runChild = (cacheDir: string, rootDir: string, mode: string, clockMs: number) => {
    const code = `
      import fs from 'node:fs';
      import path from 'node:path';
      import { mock } from 'node:test';
      const [url, root, cacheDir, mode, clockStr] = process.argv.slice(1);
      const nowMs = Number(clockStr);
      mock.timers.enable({ apis: ['Date'], now: nowMs });
      Object.defineProperty(globalThis.performance, 'now', { value: () => nowMs, configurable: true, writable: true });
      process.hrtime = Object.assign(
        (prev) => {
          const sec = Math.floor(nowMs / 1000);
          const ns = (nowMs % 1000) * 1_000_000;
          if (!prev) return [sec, ns];
          let ds = sec - prev[0], dns = ns - prev[1];
          if (dns < 0) { ds -= 1; dns += 1_000_000_000; }
          return [ds, dns];
        },
        { bigint: () => BigInt(Math.trunc(nowMs)) * 1_000_000n },
      );
      const { build } = await import(url);
      const actions = {
        emit: { version: 1, run({ root, settings }) { fs.writeFileSync(path.join(root, settings.file), settings.data); } },
      };
      const mk = (name, ch) => ({ name, action: 'emit', outputs: [name + '.txt'], settings: { file: name + '.txt', data: ch.repeat(50) } });
      if (mode === 'setup') {
        await build({ root, cacheDir, config: { steps: [mk('p', 'p')] }, actions });
        await build({ root, cacheDir, config: { steps: [mk('q', 'q')] }, actions });
      } else if (mode === 'touch-p') {
        const r = await build({ root, cacheDir, config: { steps: [mk('p', 'p')] }, actions });
        if (r.steps[0].status !== 'cached') throw new Error('expected p cached');
      } else if (mode === 'add-r') {
        await build({ root, cacheDir, config: { steps: [mk('r', 'r')] }, actions, maxBytes: 100 });
        const rp = (await build({ root, cacheDir, config: { steps: [mk('p', 'p')] }, actions })).steps[0].status;
        const rr = (await build({ root, cacheDir, config: { steps: [mk('r', 'r')] }, actions })).steps[0].status;
        const rq = (await build({ root, cacheDir, config: { steps: [mk('q', 'q')] }, actions })).steps[0].status;
        process.stdout.write(JSON.stringify({ rp, rq, rr }));
      }
      mock.timers.reset();
    `;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', code, indexUrl, rootDir, cacheDir, mode, String(clockMs)], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res.stdout;
  };
  for (const [label, tSetup, tTouch, tAdd] of [
    ['fixed clock', 1_700_000_000_000, 1_700_000_000_000, 1_700_000_000_000],
    ['backward jump', 1_700_000_000_000, 1_600_000_000_000, 1_600_000_000_000],
  ] as const) {
    const sharedCache = newFolder();
    const rootP = newFolder();
    runChild(sharedCache, rootP, 'setup', tSetup);
    runChild(sharedCache, rootP, 'touch-p', tTouch);
    assert.deepEqual(JSON.parse(runChild(sharedCache, rootP, 'add-r', tAdd)), { rp: 'cached', rq: 'ran', rr: 'cached' }, label);
  }
});

test('maxBytes handles oversized results, replacements, damaged entries and deps variants', async () => {
  const actions = {
    emit: act(({ root, settings }) => {
      for (const [file, text] of Object.entries(settings.files as Record<string, string>)) write(root, file, text);
    }),
  };
  const step = (name: string, files: Record<string, string>, extra: Partial<Step> = {}): Step => ({
    name,
    action: 'emit',
    outputs: Object.keys(files),
    settings: { files },
    ...extra,
  });

  // Oversized result is not stored and leaves existing entries alone; maxBytes 0 accepts 0-byte result and trims.
  const over = project();
  const sA = step('a', { 'a.txt': 'a'.repeat(40) });
  const sB = step('b', { 'b.txt': 'b'.repeat(40) });
  const big = step('big', { 'big.txt': 'B'.repeat(101) });
  await over.build([sA], actions, { maxBytes: 100 });
  await over.build([sB], actions, { maxBytes: 100 });
  assert.equal((await over.build([big], actions, { maxBytes: 100 })).status.big, 'ran');
  assert.equal(over.text('big.txt'), 'B'.repeat(101));
  assert.equal((await over.build([big], actions, { maxBytes: 100 })).status.big, 'ran', 'oversized not cached');
  assert.equal((await over.build([sA], actions)).status.a, 'cached', 'a left alone');
  assert.equal((await over.build([sB], actions)).status.b, 'cached', 'b left alone');

  const tiny = step('tiny', { 'tiny.txt': '1' });
  assert.equal((await over.build([tiny], actions, { maxBytes: 0 })).status.tiny, 'ran');
  assert.equal((await over.build([sA], actions)).status.a, 'cached', '1 byte rejected at maxBytes 0 without trimming');
  const empty = step('empty', { 'empty.txt': '' });
  assert.equal((await over.build([empty], actions, { maxBytes: 0 })).status.empty, 'ran');
  assert.equal((await over.build([empty], actions, { maxBytes: 0 })).status.empty, 'cached', '0-byte entry stored at maxBytes 0');
  assert.equal((await over.build([sA], actions)).status.a, 'ran', 'a trimmed after 0-byte store at maxBytes 0');
  assert.equal((await over.build([sB], actions)).status.b, 'ran', 'b trimmed after 0-byte store at maxBytes 0');

  // Replacing an existing result concurrently counts its bytes only once and marks it most recently used.
  const repCache = newFolder();
  const f1 = project({ 'in.txt': 'same' }, repCache);
  const f2 = project({ 'in.txt': 'same' }, repCache);
  const f1Started = signal();
  const f1Release = signal();
  let calls = 0;
  const raceActions = {
    make: act(async ({ root }) => {
      calls += 1;
      if (calls === 1) {
        f1Started.resolve();
        await soon(f1Release.promise, 'f1 release');
      }
      write(root, 'a.txt', 'A'.repeat(50));
    }),
    emit: actions.emit,
  };
  const raceA: Step = { name: 'a', action: 'make', inputs: ['in.txt'], outputs: ['a.txt'] };
  const raceB = step('b', { 'b.txt': 'B'.repeat(50) });
  const raceC = step('c', { 'c.txt': 'C'.repeat(50) });
  const p1 = f1.build([raceA], raceActions, { maxBytes: 100 });
  await soon(f1Started.promise, 'f1 start');
  await f2.build([raceA], raceActions, { maxBytes: 100 });
  await f2.build([raceB], raceActions, { maxBytes: 100 });
  f1Release.resolve();
  await p1;
  await f2.build([raceC], raceActions, { maxBytes: 100 });
  assert.equal((await f2.build([raceA], raceActions)).status.a, 'cached', 'replaced a kept as MRU');
  assert.equal((await f2.build([raceC], raceActions)).status.c, 'cached');
  assert.equal((await f2.build([raceB], raceActions)).status.b, 'ran', 'b evicted after a became MRU');

  // Damaged entry is excluded from maxBytes and removed when found, so healthy older entry stays.
  const dmg = project();
  await dmg.build([step('seed', { 'seed.txt': '' })], actions);
  const dA = step('a', { 'a.txt': 'A-PAYLOAD-' + 'a'.repeat(40) });
  const dB = step('b', { 'b.txt': 'B-PAYLOAD-' + 'b'.repeat(40) });
  const dC = step('c', { 'c.txt': 'C-PAYLOAD-' + 'c'.repeat(40) });
  await dmg.build([dA], actions);
  const beforeB = new Set(listAll(dmg.cacheDir));
  await dmg.build([dB], actions);
  const bAdded = addedCacheFiles(dmg.cacheDir, beforeB);
  assert.ok(bAdded.length > 0);
  const dmgSnap = newFolder();
  fs.cpSync(dmg.cacheDir, dmgSnap, { recursive: true });
  for (const file of bAdded) {
    remove(dmg.cacheDir);
    fs.cpSync(dmgSnap, dmg.cacheDir, { recursive: true });
    damageFile(path.join(dmg.cacheDir, file));
    await dmg.build([dC], actions, { maxBytes: 100 });
    assert.deepEqual(
      bAdded.filter((f) => fs.existsSync(path.join(dmg.cacheDir, f))),
      [],
      `damaged b files removed when trimming after breaking ${file}`,
    );
    assert.equal((await dmg.build([dA], actions)).status.a, 'cached', `healthy a kept when b's ${file} was damaged`);
    assert.equal((await dmg.build([dC], actions)).status.c, 'cached');
  }

  // Trimming happens only right after storing (not on cache hit, cache: false, or mid-run input change).
  const trim = project({ 'src.txt': 'v1' });
  const tA = step('a', { 'a.txt': 'a'.repeat(50) });
  const tB = step('b', { 'b.txt': 'b'.repeat(50) });
  await trim.build([tA], actions);
  await trim.build([tB], actions);
  assert.equal((await trim.build([tA], actions, { maxBytes: 60 })).status.a, 'cached');
  assert.equal((await trim.build([tB], actions)).status.b, 'cached', 'cache hit did not trim');
  await trim.build([step('nc', { 'nc.txt': 'n'.repeat(50) }, { cache: false })], actions, { maxBytes: 60 });
  assert.equal((await trim.build([tA], actions)).status.a, 'cached', 'cache: false did not trim');
  assert.equal((await trim.build([tB], actions)).status.b, 'cached');
  const raceStep: Step = { name: 'r', action: 'mutate', inputs: ['src.txt'], outputs: ['r.txt'] };
  await trim.build([raceStep], { mutate: act(({ root }) => { trim.put('src.txt', 'v2'); write(root, 'r.txt', 'r'.repeat(50)); }) }, { maxBytes: 60 });
  assert.equal((await trim.build([tA], actions)).status.a, 'cached', 'skipped store did not trim');
  assert.equal((await trim.build([tB], actions)).status.b, 'cached');
  assert.equal((await trim.build([step('nc', { 'nc.txt': 'n'.repeat(50) })], actions)).status.nc, 'ran', 'cache: false result was not stored');

  // deps variants have independent size and use order.
  const vp = project({ 'src.txt': 'same', 'extra.txt': '1' });
  const vActions = {
    make: act(({ root }) => {
      const tag = read(root, 'extra.txt');
      write(root, 'out.txt', tag.repeat(40));
      write(root, 'gen/make.deps', 'extra.txt\n');
    }),
    emit: actions.emit,
  };
  const vStep: Step = { name: 'v', action: 'make', inputs: ['src.txt'], outputs: ['out.txt'], deps: 'gen/make.deps' };
  const xStep = step('x', { 'x.txt': 'x'.repeat(40) });
  await vp.build([vStep], vActions);
  vp.put('extra.txt', '2');
  await vp.build([vStep], vActions);
  vp.put('extra.txt', '1');
  assert.equal((await vp.build([vStep], vActions)).status.v, 'cached', 'touch variant 1');
  await vp.build([xStep], vActions, { maxBytes: 90 });
  assert.equal((await vp.build([vStep], vActions)).status.v, 'cached', 'variant 1 kept');
  assert.equal((await vp.build([xStep], vActions)).status.x, 'cached', 'x kept');
  vp.put('extra.txt', '2');
  assert.equal((await vp.build([vStep], vActions)).status.v, 'ran', 'variant 2 evicted');
});

test('only builds the chosen steps and leaves the rest untouched', async () => {
  const p = project({ 'src/a.txt': 'a1', 'src/d.txt': 'd1', 'extra.txt': 'e' });
  let failA = false;
  let ranCount = 0;
  const actions = {
    a: act(({ root }) => {
      ranCount += 1;
      if (failA) throw new Error('boom');
      write(root, 'gen/a.txt', read(root, 'src/a.txt'));
    }),
    b: act(({ root }) => {
      ranCount += 1;
      write(root, 'gen/b.txt', read(root, 'gen/a.txt'));
    }),
    c: act(({ root }) => {
      ranCount += 1;
      write(root, 'dist/c.txt', read(root, 'gen/b.txt'));
      write(root, 'gen/c.deps', 'extra.txt\n');
    }),
    d: act(({ root }) => {
      ranCount += 1;
      write(root, 'dist/d.txt', read(root, 'src/d.txt'));
      write(root, 'gen/d.deps', 'extra.txt\n');
    }),
  };
  const steps: Step[] = [
    { name: 'c', action: 'c', outputs: ['dist/c.txt'], after: ['b'], deps: 'gen/c.deps' },
    { name: 'a', action: 'a', inputs: ['src/a.txt'], outputs: ['gen/a.txt'] },
    { name: 'd', action: 'd', inputs: ['src/d.txt'], outputs: ['dist/d.txt'], deps: 'gen/d.deps' },
    { name: 'b', action: 'b', outputs: ['gen/b.txt'], after: ['a'] },
  ];

  assert.equal((await p.build(steps, actions)).ok, true);
  p.put('gen/c.deps', 'extra.txt\n');
  p.put('gen/d.deps', 'extra.txt\n');

  p.put('src/a.txt', 'a2');
  p.put('src/d.txt', 'd2');
  const partial = await p.build(steps, actions, { only: ['b', 'b'] });
  assert.equal(partial.ok, true);
  assert.deepEqual(
    partial.steps.map((s) => [s.name, s.status]),
    [['c', 'skipped'], ['a', 'ran'], ['d', 'skipped'], ['b', 'ran']],
  );
  assert.equal(p.text('gen/b.txt'), 'a2');
  assert.equal(p.text('dist/c.txt'), 'a1', 'unselected c output kept');
  assert.equal(p.text('gen/c.deps'), 'extra.txt\n', 'unselected c deps kept');
  assert.equal(p.text('dist/d.txt'), 'd1', 'unselected d output kept');
  assert.equal(p.text('gen/d.deps'), 'extra.txt\n', 'unselected d deps kept');

  // Empty only builds nothing and leaves all outputs alone.
  ranCount = 0;
  const none = await p.build(steps, actions, { only: [] });
  assert.equal(none.ok, true);
  assert.equal(ranCount, 0);
  assert.deepEqual(
    none.steps.map((s) => [s.name, s.status]),
    [['c', 'skipped'], ['a', 'skipped'], ['d', 'skipped'], ['b', 'skipped']],
  );
  assert.equal(p.text('dist/c.txt'), 'a1');
  assert.equal(p.text('gen/b.txt'), 'a2');

  // Failure in a removes selected a and b, while leaving unselected c (even though after b!) and d intact.
  failA = true;
  p.put('src/a.txt', 'a3');
  const failed = await p.build(steps, actions, { only: ['b'] });
  assert.equal(failed.ok, false);
  assert.deepEqual(
    failed.steps.map((s) => [s.name, s.status]),
    [['c', 'skipped'], ['a', 'failed'], ['d', 'skipped'], ['b', 'skipped']],
  );
  assert.equal(p.text('gen/a.txt'), null, 'failed a removed');
  assert.equal(p.text('gen/b.txt'), null, 'selected skipped b removed');
  assert.equal(p.text('dist/c.txt'), 'a1', 'unselected c kept even when upstream failed');
  assert.equal(p.text('gen/c.deps'), 'extra.txt\n', 'unselected c deps kept even when upstream failed');
  assert.equal(p.text('dist/d.txt'), 'd1', 'unselected d kept');
  assert.equal(p.text('gen/d.deps'), 'extra.txt\n', 'unselected d deps kept');

  // Transitive 2-hop selection: only: ['c'] over e -> c -> b -> a builds a, b, c while leaving d and e untouched.
  const tp = project({ 'src/a.txt': 'a1', 'src/d.txt': 'd1', 'extra.txt': 'e' });
  let failDeepA = false;
  const tActions = {
    ...actions,
    a: act(({ root }) => {
      if (failDeepA) throw new Error('deep boom');
      write(root, 'gen/a.txt', read(root, 'src/a.txt'));
    }),
    e: act(({ root }) => {
      write(root, 'dist/e.txt', read(root, 'dist/c.txt'));
      write(root, 'gen/e.deps', 'extra.txt\n');
    }),
  };
  const tSteps: Step[] = [
    ...steps,
    { name: 'e', action: 'e', outputs: ['dist/e.txt'], after: ['c'], deps: 'gen/e.deps' },
  ];
  assert.equal((await tp.build(tSteps, tActions)).ok, true);
  tp.put('src/a.txt', 'a2');
  tp.put('src/d.txt', 'd2');
  const deep = await tp.build(tSteps, tActions, { only: ['c'] });
  assert.equal(deep.ok, true);
  assert.deepEqual(deep.status, { c: 'ran', a: 'ran', d: 'skipped', b: 'ran', e: 'skipped' }, '2-hop transitive selection');
  assert.equal(tp.text('dist/c.txt'), 'a2');
  assert.equal(tp.text('dist/e.txt'), 'a1', 'unselected downstream e output kept');
  assert.equal(tp.text('gen/e.deps'), 'extra.txt\n', 'unselected downstream e deps kept');
  assert.equal(tp.text('dist/d.txt'), 'd1', 'unselected d output kept');

  failDeepA = true;
  tp.put('src/a.txt', 'a3');
  const deepFail = await tp.build(tSteps, tActions, { only: ['c'] });
  assert.equal(deepFail.ok, false);
  assert.deepEqual(deepFail.status, { c: 'skipped', a: 'failed', d: 'skipped', b: 'skipped', e: 'skipped' });
  assert.equal(tp.text('gen/a.txt'), null);
  assert.equal(tp.text('gen/b.txt'), null);
  assert.equal(tp.text('dist/c.txt'), null);
  assert.equal(fs.existsSync(tp.full('gen/c.deps')), false);
  assert.equal(tp.text('dist/e.txt'), 'a1', 'unselected downstream e kept on transitive failure');
  assert.equal(tp.text('gen/e.deps'), 'extra.txt\n');

  // Validation: full config is still checked and missing names in only are reported once per name.
  const badSteps: Step[] = [...steps.slice(0, 3), { name: 'b', action: 'missing-action', after: ['a'] }];
  await assert.rejects(p.build(steps, actions, { only: ['ghost', 'ghost'] }), (err) => {
    assert.ok(err instanceof ConfigError);
    assert.deepEqual(err.problems.map((m) => `${m.step} ${m.code}`).sort(), ['ghost unknown-step']);
    return true;
  });
  await assert.rejects(p.build(badSteps, actions, { only: ['d', 'ghost'] }), (err) => {
    assert.ok(err instanceof ConfigError);
    assert.deepEqual(err.problems.map((m) => `${m.step} ${m.code}`).sort(), ['b unknown-action', 'ghost unknown-step']);
    return true;
  });
  await assert.rejects(p.build(badSteps, actions, { only: [] }), (err) => {
    assert.ok(err instanceof ConfigError);
    assert.deepEqual(err.problems.map((m) => `${m.step} ${m.code}`).sort(), ['b unknown-action']);
    return true;
  });
});

test('pools cap matching actions without blocking other steps or cache hits', async () => {
  const p = project({ 'cached.txt': 'ok', 'deps.txt': 'd1', 'dmg.txt': 'DAMAGED-HEAVY-PAYLOAD' });
  const pools = { heavy: 1, light: 2 };
  const primeActions = {
    copy: act(({ root, settings }) => {
      write(root, settings.to, read(root, settings.from));
      if (settings.deps) write(root, settings.deps, 'deps.txt\n');
    }),
  };
  const cachedHeavyStep: Step = { name: 'cachedHeavy', action: 'copy', inputs: ['cached.txt'], outputs: ['out/cached.txt'], pool: 'heavy', settings: { from: 'cached.txt', to: 'out/cached.txt' } };
  const cachedDepsStep: Step = { name: 'cachedDeps', action: 'copy', inputs: ['cached.txt'], outputs: ['out/deps.txt'], deps: 'gen/d.deps', pool: 'heavy', settings: { from: 'deps.txt', to: 'out/deps.txt', deps: 'gen/d.deps' } };
  const damagedHeavyStep: Step = { name: 'damagedHeavy', action: 'copy', inputs: ['dmg.txt'], outputs: ['out/dmg.txt'], pool: 'heavy', settings: { name: 'damagedHeavy', from: 'dmg.txt', to: 'out/dmg.txt', heavy: true } };
  await p.build([], primeActions, { config: { pools, steps: [cachedHeavyStep, cachedDepsStep] } });
  const beforeDmg = new Set(listAll(p.cacheDir));
  await p.build([], primeActions, { config: { pools, steps: [damagedHeavyStep] } });
  const dmgAdded = addedCacheFiles(p.cacheDir, beforeDmg);
  assert.ok(dmgAdded.length > 0, 'damagedHeavy added files to cache');
  for (const file of dmgAdded) damageFile(path.join(p.cacheDir, file));
  p.remove('out/cached.txt', 'out/deps.txt', 'out/dmg.txt');

  let running = 0;
  let maxRunning = 0;
  let heavyRunning = 0;
  let maxHeavy = 0;
  const heavyOrder: string[] = [];
  const h1Started = signal();
  const h1Release = signal();
  const afterCachedStarted = signal();
  const afterDepsStarted = signal();
  const l1Started = signal();
  let h1Failed = false;

  const actions = {
    copy: act(async ({ root, settings }) => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      if (settings.heavy) {
        heavyRunning += 1;
        maxHeavy = Math.max(maxHeavy, heavyRunning);
        heavyOrder.push(settings.name);
      }
      try {
        if (settings.name === 'h1') {
          h1Started.resolve();
          await soon(h1Release.promise, 'h1 release');
          if (h1Failed) throw new Error('h1 boom');
        } else if (settings.name === 'afterCached') {
          afterCachedStarted.resolve();
        } else if (settings.name === 'afterDeps') {
          afterDepsStarted.resolve();
        } else if (settings.name === 'l1') {
          l1Started.resolve();
        }
        await letOthersRun();
        if (settings.to) write(root, settings.to, settings.name);
      } finally {
        running -= 1;
        if (settings.heavy) heavyRunning -= 1;
      }
    }),
  };

  const steps: Step[] = [
    { name: 'h1', action: 'copy', pool: 'heavy', settings: { name: 'h1', heavy: true } },
    { name: 'h2', action: 'copy', pool: 'heavy', settings: { name: 'h2', heavy: true } },
    cachedHeavyStep,
    { name: 'afterCached', action: 'copy', after: ['cachedHeavy'], settings: { name: 'afterCached' } },
    cachedDepsStep,
    { name: 'afterDeps', action: 'copy', after: ['cachedDeps'], settings: { name: 'afterDeps' } },
    damagedHeavyStep,
    { name: 'h3', action: 'copy', pool: 'heavy', cache: false, settings: { name: 'h3', heavy: true } },
    { name: 'l1', action: 'copy', pool: 'light', settings: { name: 'l1' } },
  ];

  h1Failed = true;
  const run = p.build(steps, actions, { config: { pools, steps }, jobs: 2 });
  let res;
  try {
    await soon(h1Started.promise, 'h1 started');
    // While h1 holds the only heavy slot, cachedHeavy and cachedDeps restore immediately (unlocking afterCached & afterDeps),
    // and l1 runs without being blocked behind h2.
    await soon(afterCachedStarted.promise, 'afterCached started while heavy is full');
    await soon(afterDepsStarted.promise, 'afterDeps started while heavy is full');
    await soon(l1Started.promise, 'l1 started without waiting on blocked h2');
    assert.deepEqual(heavyOrder, ['h1'], 'h2, damagedHeavy and h3 must still wait for heavy');
  } finally {
    h1Release.resolve();
    res = await run;
  }
  assert.equal(res.status.h1, 'failed');
  assert.equal(res.status.cachedHeavy, 'cached');
  assert.equal(res.status.cachedDeps, 'cached');
  assert.equal(res.status.h2, 'ran', 'heavy slot released after h1 failed');
  assert.equal(res.status.damagedHeavy, 'ran');
  assert.equal(res.status.h3, 'ran');
  assert.equal(maxHeavy, 1, 'heavy pool never exceeded 1');
  assert.ok(maxRunning <= 2, 'jobs never exceeded 2');
  assert.deepEqual(heavyOrder, ['h1', 'h2', 'damagedHeavy', 'h3'], 'heavy steps ran in build.json order');

  // When a pool frees up, a higher step waiting on that pool beats a lower step with no pool.
  const q = project();
  const started: string[] = [];
  const g1 = signal();
  const gFree = signal();
  const s1Ready = signal();
  const freeReady = signal();
  const thirdStarted = signal();
  const prioActions = {
    work: act(async ({ settings }) => {
      started.push(settings.name);
      if (started.length === 3) thirdStarted.resolve();
      if (settings.name === 'a') {
        s1Ready.resolve();
        await soon(g1.promise, 'a release');
      } else if (settings.name === 'c') {
        freeReady.resolve();
        await soon(gFree.promise, 'c release');
      }
    }),
  };
  const prioSteps: Step[] = [
    { name: 'a', action: 'work', pool: 'heavy', settings: { name: 'a' } },
    { name: 'b', action: 'work', pool: 'heavy', settings: { name: 'b' } },
    { name: 'c', action: 'work', settings: { name: 'c' } },
    { name: 'd', action: 'work', settings: { name: 'd' } },
  ];
  const prioRun = q.build(prioSteps, prioActions, { config: { pools: { heavy: 1 }, steps: prioSteps }, jobs: 2 });
  try {
    await soon(s1Ready.promise, 'a started');
    await soon(freeReady.promise, 'c started');
    g1.resolve();
    await soon(thirdStarted.promise, 'third step started');
    assert.deepEqual(new Set(started.slice(0, 2)), new Set(['a', 'c']), 'a and c run first concurrently');
    assert.equal(started[2], 'b', 'higher waiting pool step b beats lower free step d');
  } finally {
    g1.resolve();
    gFree.resolve();
    await prioRun;
  }

  // Missing input fails right away and a cached step restores even when jobs is 1 and full.
  const r = project({ 'ok.txt': 'v', 'old.txt': 'old' });
  const rPrime = { copy: act(({ root }) => write(root, 'ok.out', read(root, 'ok.txt'))) };
  const okStep: Step = { name: 'ok', action: 'copy', inputs: ['ok.txt'], outputs: ['ok.out'], pool: 'heavy' };
  await r.build([okStep], rPrime, { config: { pools: { heavy: 1 }, steps: [okStep] } });
  r.remove('ok.out');
  r.put('after-missing.out', 'stale');
  let sawOkRestored = false;
  let sawMissingRemoved = false;
  const rSteps: Step[] = [
    { name: 'hold', action: 'hold', pool: 'heavy' },
    okStep,
    { name: 'miss', action: 'hold', inputs: ['does-not-exist.txt'], pool: 'heavy' },
    { name: 'afterMiss', action: 'hold', after: ['miss'], outputs: ['after-missing.out'] },
  ];
  const rRes = await r.build(
    rSteps,
    {
      copy: rPrime.copy,
      hold: act(async () => {
        await waitFor(
          () => r.text('ok.out') === 'v' && r.text('after-missing.out') === null,
          'ok restored and afterMiss removed while hold runs',
        );
        sawOkRestored = r.text('ok.out') === 'v';
        sawMissingRemoved = r.text('after-missing.out') === null;
      }),
    },
    { config: { pools: { heavy: 1 }, steps: rSteps }, jobs: 1 },
  );
  assert.equal(sawOkRestored, true, 'cached step restored without waiting for jobs or pool');
  assert.equal(sawMissingRemoved, true, 'missing input failed and skipped dependent right away');
  assert.deepEqual(rRes.status, { hold: 'ran', ok: 'cached', miss: 'failed', afterMiss: 'skipped' });
});

test('pools are validated, stay per build, and do not change the cache key', async () => {
  // Changing pool or pools limits does not invalidate the cache.
  const p = project({ 'in.txt': 'v1' });
  const actions = { copy: act(({ root }) => write(root, 'out.txt', read(root, 'in.txt'))) };
  const baseStep: Step = { name: 's', action: 'copy', inputs: ['in.txt'], outputs: ['out.txt'] };
  assert.equal((await p.build([baseStep], actions)).status.s, 'ran');
  assert.equal(
    (await p.build([], actions, { config: { pools: { heavy: 1 }, steps: [{ ...baseStep, pool: 'heavy' }] } })).status.s,
    'cached',
    'adding pool keeps cache',
  );
  assert.equal(
    (await p.build([], actions, { config: { pools: { heavy: 4, light: 2 }, steps: [{ ...baseStep, pool: 'light' }] } })).status.s,
    'cached',
    'changing pool and limit keeps cache',
  );
  assert.equal((await p.build([baseStep], actions)).status.s, 'cached', 'removing pool keeps cache');

  // Pools are per build: two folders with pools: { heavy: 1 } run their heavy actions concurrently.
  const one = project();
  const two = project();
  let started = 0;
  const both = signal();
  const wait = {
    work: act(async () => {
      started += 1;
      if (started === 2) both.resolve();
      await soon(both.promise, 'other folder heavy step');
    }),
  };
  const cfg: Config = { pools: { heavy: 1 }, steps: [{ name: 's', action: 'work', pool: 'heavy' }] };
  await Promise.all([one.build([], wait, { config: cfg }), two.build([], wait, { config: cfg })]);

  // checkConfig validation for pools.
  const check = (config: Config) => checkConfig(config, { work: act(() => {}) }).map((m) => `${m.step} ${m.code}`).sort();
  assert.deepEqual(check({ steps: [{ name: 'a', action: 'work', pool: 'heavy' }] }), ['a unknown-pool']);
  assert.deepEqual(check({ pools: {}, steps: [{ name: 'a', action: 'work', pool: 'heavy' }] }), ['a unknown-pool']);
  assert.deepEqual(check({ pools: {}, steps: [{ name: 'a', action: 'work', pool: 'toString' }] }), ['a unknown-pool']);
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(check({ pools: { heavy: bad }, steps: [{ name: 'a', action: 'work', pool: 'heavy' }] }), ['a unknown-pool'], String(bad));
  }
  assert.deepEqual(check({ pools: { heavy: 2 }, steps: [{ name: 'a', action: 'work', pool: 'heavy' }] }), []);
});

test('symbolic links in inputs and deps are followed safely', async () => {
  const realRoot = newFolder();
  const symRoot = path.join(base, `sym-root-${++folders}`);
  fs.symlinkSync(realRoot, symRoot);
  const siblingPrefix = `${realRoot}-other`;
  fs.mkdirSync(siblingPrefix);
  fs.writeFileSync(path.join(siblingPrefix, 'secret.txt'), 'sibling');
  const outside = newFolder();
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
  const cacheDir = newFolder();

  const put = (rel: string, text: string) => {
    const full = path.join(realRoot, rel);
    remove(full);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  };
  const link = (rel: string, target: string) => {
    const full = path.join(realRoot, rel);
    remove(full);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.symlinkSync(target, full);
  };

  put('shared/real.txt', 'v1');
  put('shared/same.txt', 'v1');
  put('shared/diff.txt', 'v2');
  put('shared-dir/item.txt', 'd1');
  put('src/.hidden', 'h1');
  link('src/link.txt', '../shared/real.txt');
  link('src/good', '.hidden');
  // Dot-prefixed link pointing outside must be ignored before following.
  link('src/.bad', path.join(outside, 'secret.txt'));
  // Diamond (not a cycle): two links to the same folder inside root.
  link('src/a', '../shared-dir');
  link('src/b', '../shared-dir');

  let depsContent = 'aliases/x.txt\n';
  let symlinkDepsFile = false;
  link('aliases/x.txt', '../shared/real.txt');
  put('src/other.txt', 'o');
  put('src/up.txt', 'u');

  const actions = {
    up: act(({ root }) => write(root, 'gen/up.txt', read(root, 'src/up.txt'))),
    other: act(({ root }) => write(root, 'gen/other.txt', read(root, 'src/other.txt'))),
    pack: act(({ root }) => {
      write(root, 'dist/out.txt', `${read(root, 'src/link.txt')}|${read(root, 'src/good')}|${read(root, 'src/a/item.txt')}|${read(root, 'aliases/x.txt')}`);
      if (symlinkDepsFile) {
        write(root, 'gen/real.deps', depsContent);
        fs.symlinkSync('real.deps', path.join(root, 'gen/pack.deps'));
      } else {
        write(root, 'gen/pack.deps', depsContent);
      }
    }),
  };
  const steps: Step[] = [
    { name: 'up', action: 'up', inputs: ['src/up.txt'], outputs: ['gen/up.txt'] },
    { name: 'other', action: 'other', inputs: ['src/other.txt'], outputs: ['gen/other.txt'] },
    { name: 'pack', action: 'pack', inputs: ['src/'], outputs: ['dist/out.txt'], after: ['up'], deps: 'gen/pack.deps' },
  ];
  const run = async () => {
    const r = await build({ root: symRoot, cacheDir, config: { steps }, actions });
    return { ...r, status: Object.fromEntries(r.steps.map((s) => [s.name, s.status])) };
  };

  assert.equal((await run()).status.pack, 'ran', 'initial build through symlinked root');
  assert.equal(fs.readFileSync(path.join(realRoot, 'dist/out.txt'), 'utf8'), 'v1|h1|d1|v1');

  // Repointing to a different file with identical bytes and exec bit stays cached.
  link('src/link.txt', '../shared/same.txt');
  assert.equal((await run()).status.pack, 'cached', 'repointed input link with identical bytes');

  // Repointing to different bytes or editing the dotfile target triggers rebuild.
  link('src/link.txt', '../shared/diff.txt');
  assert.equal((await run()).status.pack, 'ran', 'repointed input link with different bytes');
  put('src/.hidden', 'h2');
  assert.equal((await run()).status.pack, 'ran', 'dotfile target of non-dot link changed');
  put('shared-dir/item.txt', 'd2');
  assert.equal((await run()).status.pack, 'ran', 'diamond folder target changed');

  // Deps link pointing to upstream (after) output is allowed.
  link('aliases/up.txt', '../gen/up.txt');
  depsContent = 'aliases/x.txt\naliases/up.txt\n';
  put('src/bump.txt', '1');
  assert.equal((await run()).status.pack, 'ran', 'deps link to after output allowed');
  put('shared/real.txt', 'v1-changed');
  assert.equal((await run()).status.pack, 'ran', 'deps link target changed');
  put('shared/real.txt', 'v1');
  assert.equal((await run()).status.pack, 'cached', 'deps link target reverted hits cache');

  // Input symlink failures: escape, prefix-sibling escape, folder escape, broken, cycle, self-cycle.
  const badInputs: [string, () => void, () => void][] = [
    ['escape outside', () => link('src/esc', path.join(outside, 'secret.txt')), () => remove(path.join(realRoot, 'src/esc'))],
    ['prefix sibling escape', () => link('src/sib', path.join(siblingPrefix, 'secret.txt')), () => remove(path.join(realRoot, 'src/sib'))],
    ['folder escape', () => link('src/escdir', outside), () => remove(path.join(realRoot, 'src/escdir'))],
    ['broken link', () => link('src/broken', 'does-not-exist'), () => remove(path.join(realRoot, 'src/broken'))],
    ['parent cycle', () => link('src/loop', '..'), () => remove(path.join(realRoot, 'src/loop'))],
    ['ancestor cycle', () => link('shared-dir/back', '../shared-dir'), () => remove(path.join(realRoot, 'shared-dir/back'))],
    ['self cycle', () => link('src/self', 'self'), () => remove(path.join(realRoot, 'src/self'))],
  ];
  for (const [label, setup, teardown] of badInputs) {
    setup();
    const res = await run();
    assert.equal(res.status.pack, 'failed', label);
    assert.equal(fs.existsSync(path.join(realRoot, 'dist/out.txt')), false, `${label}: output removed`);
    teardown();
  }
  assert.equal((await run()).status.pack, 'cached', 'recovered after removing bad input links');

  // Directly declared single-file input symlinks are also followed and checked safely.
  const singleActions = {
    copy: act(({ root, settings }) => write(root, 'single-out.txt', read(root, settings.from))),
  };
  const runSingle = (from = 'single-link') =>
    build({ root: symRoot, cacheDir, config: { steps: [{ name: 's', action: 'copy', inputs: [from], outputs: ['single-out.txt'], settings: { from } }] }, actions: singleActions });
  link('single-link', 'shared/real.txt');
  assert.equal((await runSingle()).steps[0].status, 'ran', 'valid single-file input link');
  assert.equal(fs.readFileSync(path.join(realRoot, 'single-out.txt'), 'utf8'), 'v1');
  link('single-link', 'shared/same.txt');
  assert.equal((await runSingle()).steps[0].status, 'cached', 'repointed single-file input link with same bytes');
  link('single-link', 'shared/diff.txt');
  assert.equal((await runSingle()).steps[0].status, 'ran', 'repointed single-file input link with different bytes');
  link('esc-dir', outside);
  for (const [label, target, inputPath] of [
    ['single outside escape', path.join(outside, 'secret.txt'), 'single-link'],
    ['single sibling escape', path.join(siblingPrefix, 'secret.txt'), 'single-link'],
    ['single broken link', 'does-not-exist', 'single-link'],
    ['single self cycle', 'single-link', 'single-link'],
    ['single intermediate dir escape', null, 'esc-dir/secret.txt'],
  ] as const) {
    if (target !== null) link('single-link', target);
    const res = await runSingle(inputPath);
    assert.equal(res.steps[0].status, 'failed', label);
    assert.equal(fs.existsSync(path.join(realRoot, 'single-out.txt')), false, `${label}: output removed`);
  }
  remove(path.join(realRoot, 'single-link'));
  remove(path.join(realRoot, 'esc-dir'));

  // Deps symlink failures: points to non-after output, own output, escapes root, broken, or deps file itself is a symlink.
  link('aliases/sneak.txt', '../gen/other.txt');
  link('aliases/own.txt', '../dist/out.txt');
  link('aliases/esc.txt', path.join(outside, 'secret.txt'));
  link('aliases/broken.txt', 'nowhere');
  for (const [label, content, asLink] of [
    ['deps link to non-after output', 'aliases/sneak.txt\n', false],
    ['deps link to own output', 'aliases/own.txt\n', false],
    ['deps link escapes root', 'aliases/esc.txt\n', false],
    ['deps broken link', 'aliases/broken.txt\n', false],
    ['deps file itself is symlink', 'aliases/x.txt\n', true],
  ] as const) {
    put('src/bump.txt', label);
    depsContent = content;
    symlinkDepsFile = asLink;
    const res = await run();
    assert.equal(res.status.pack, 'failed', label);
    assert.equal(fs.existsSync(path.join(realRoot, 'dist/out.txt')), false);
    assert.equal(fs.lstatSync(path.join(realRoot, 'gen/pack.deps'), { throwIfNoEntry: false }), undefined);
  }
});

test('symbolic links in outputs are stored verbatim and never followed', async () => {
  const p = project({ 'src.txt': 'a', 'shared/a.txt': 'same', 'shared/b.txt': 'same', 'shared/big.txt': 'B'.repeat(100) });
  const victim = newFolder();
  fs.writeFileSync(path.join(victim, 'keep.txt'), 'safe');
  const victimFile = path.join(victim, 'file.txt');
  fs.writeFileSync(victimFile, 'same');

  let mode: 'dangling' | 'link-a' | 'link-b' | 'regular' = 'dangling';
  const actions = {
    prod: act(({ root }) => {
      fs.mkdirSync(path.join(root, 'dist/sub'), { recursive: true });
      write(root, 'dist/sub/page.html', 'page');
      if (mode === 'dangling') {
        fs.symlinkSync('missing-target', path.join(root, 'dist/cur'));
        fs.symlinkSync('missing-single', path.join(root, 'single'));
      } else if (mode === 'link-a') {
        fs.symlinkSync('../shared/a.txt', path.join(root, 'dist/cur'));
        fs.symlinkSync('shared/a.txt', path.join(root, 'single'));
      } else if (mode === 'link-b') {
        fs.symlinkSync('../shared/b.txt', path.join(root, 'dist/cur'));
        fs.symlinkSync('shared/b.txt', path.join(root, 'single'));
      } else {
        write(root, 'dist/cur', 'same');
        write(root, 'single', 'same');
      }
    }),
    down: act(({ root }) => {
      const st = fs.lstatSync(path.join(root, 'dist/cur'));
      const desc = st.isSymbolicLink() ? `link:${fs.readlinkSync(path.join(root, 'dist/cur'))}` : `file:${read(root, 'dist/cur')}`;
      write(root, 'out/down.txt', desc);
    }),
    linkOnly: act(({ root }) => {
      fs.symlinkSync('shared/big.txt', path.join(root, 'big-link'));
    }),
    small: act(({ root }) => write(root, 'small.txt', '1234567890')),
  };
  const steps: Step[] = [
    { name: 'prod', action: 'prod', inputs: ['src.txt'], outputs: ['dist/', 'single'] },
    { name: 'down', action: 'down', outputs: ['out/down.txt'], after: ['prod'] },
  ];

  // Dangling symlinks succeed (including as single-file output) and are restored verbatim.
  assert.deepEqual((await p.build(steps, actions)).status, { prod: 'ran', down: 'ran' }, 'dangling output link');
  assert.equal(fs.readlinkSync(p.full('dist/cur')), 'missing-target');
  assert.equal(fs.readlinkSync(p.full('single')), 'missing-single');
  assert.equal(p.text('out/down.txt'), 'link:missing-target');

  // Unchanged output symlink keeps its lstat mtime on restore.
  fs.lutimesSync(p.full('dist/cur'), 1000, 1000);
  p.remove('dist/sub/page.html');
  assert.equal((await p.build(steps, actions)).status.prod, 'cached');
  assert.equal(fs.lstatSync(p.full('dist/cur')).mtimeMs, 1_000_000, 'unchanged output link kept mtime');
  assert.equal(p.text('dist/sub/page.html'), 'page');

  // Switching link target (even with identical target file bytes) updates downstream and restores verbatim.
  mode = 'link-a';
  p.put('src.txt', 'link-a');
  assert.deepEqual((await p.build(steps, actions)).status, { prod: 'ran', down: 'ran' });
  mode = 'link-b';
  p.put('src.txt', 'link-b');
  assert.deepEqual((await p.build(steps, actions)).status, { prod: 'ran', down: 'ran' });
  assert.equal(p.text('out/down.txt'), 'link:../shared/b.txt');

  // Changing bytes of a.txt without changing link target keeps downstream cached.
  p.put('src.txt', 'link-a');
  p.put('shared/a.txt', 'changed-bytes');
  assert.deepEqual((await p.build(steps, actions)).status, { prod: 'cached', down: 'cached' });
  assert.equal(fs.readlinkSync(p.full('dist/cur')), '../shared/a.txt');

  // Switching link <-> regular file never writes through an existing symlink.
  mode = 'regular';
  p.put('src.txt', 'regular');
  assert.deepEqual((await p.build(steps, actions)).status, { prod: 'ran', down: 'ran' });
  assert.equal(p.text('out/down.txt'), 'file:same');

  p.remove('dist/cur', 'single');
  fs.symlinkSync(victimFile, p.full('dist/cur'));
  fs.symlinkSync(victimFile, p.full('single'));
  assert.equal((await p.build(steps, actions)).status.prod, 'cached');
  assert.equal(fs.lstatSync(p.full('dist/cur')).isFile(), true, 'link replaced by regular file');
  assert.equal(fs.lstatSync(p.full('single')).isFile(), true, 'single link replaced by regular file');
  assert.equal(fs.readFileSync(victimFile, 'utf8'), 'same');

  // Parent-folder symlink traps inside declared output folder are unlinked, never followed.
  p.remove('dist/sub');
  fs.symlinkSync(victim, p.full('dist/sub'));
  fs.symlinkSync(victim, p.full('dist/extra-link'));
  assert.equal((await p.build(steps, actions)).status.prod, 'cached');
  assert.equal(fs.lstatSync(p.full('dist/sub')).isDirectory(), true);
  assert.equal(p.text('dist/sub/page.html'), 'page');
  assert.equal(fs.lstatSync(p.full('dist/extra-link'), { throwIfNoEntry: false }), undefined);
  assert.equal(fs.readFileSync(path.join(victim, 'keep.txt'), 'utf8'), 'safe');
  assert.equal(fs.existsSync(path.join(victim, 'page.html')), false);

  // Declared output folder itself replaced by a symlink is unlinked, never followed.
  p.remove('dist');
  fs.symlinkSync(victim, p.full('dist'));
  assert.equal((await p.build(steps, actions)).status.prod, 'cached');
  assert.equal(fs.lstatSync(p.full('dist')).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(victim, 'keep.txt'), 'utf8'), 'safe');

  // Ancestor-folder symlink above a declared single-file output (and nested folder output) is never followed.
  const sp = project({ 'in.txt': 'NEW' });
  const spVictim = newFolder();
  fs.writeFileSync(path.join(spVictim, 'a.txt'), 'VICTIM');
  let createTrapLink = false;
  const spActions = {
    make: act(({ root }) => {
      if (createTrapLink) {
        fs.symlinkSync(spVictim, path.join(root, 'dist'));
        return;
      }
      write(root, 'dist/a.txt', read(root, 'in.txt'));
    }),
  };
  const spStep: Step = { name: 'make', action: 'make', inputs: ['in.txt'], outputs: ['dist/a.txt'] };
  assert.equal((await sp.build([spStep], spActions)).status.make, 'ran');
  sp.remove('dist');
  fs.symlinkSync(spVictim, sp.full('dist'));
  assert.equal((await sp.build([spStep], spActions)).status.make, 'cached', 'single-file output restore replaces parent symlink');
  assert.equal(fs.lstatSync(sp.full('dist')).isDirectory(), true);
  assert.equal(sp.text('dist/a.txt'), 'NEW');
  assert.equal(fs.readFileSync(path.join(spVictim, 'a.txt'), 'utf8'), 'VICTIM');

  sp.remove('dist');
  fs.symlinkSync(spVictim, sp.full('dist'));
  sp.put('in.txt', 'NEW2');
  assert.equal((await sp.build([spStep], spActions)).status.make, 'ran', 'single-file output rerun unlinks parent symlink');
  assert.equal(fs.lstatSync(sp.full('dist')).isDirectory(), true);
  assert.equal(sp.text('dist/a.txt'), 'NEW2');
  assert.equal(fs.readFileSync(path.join(spVictim, 'a.txt'), 'utf8'), 'VICTIM');

  sp.remove('dist', 'in.txt');
  fs.symlinkSync(spVictim, sp.full('dist'));
  assert.equal((await sp.build([spStep], spActions)).status.make, 'failed', 'failed step unlinks parent symlink');
  assert.equal(fs.lstatSync(sp.full('dist'), { throwIfNoEntry: false }), undefined);
  assert.equal(fs.readFileSync(path.join(spVictim, 'a.txt'), 'utf8'), 'VICTIM');

  sp.put('in.txt', 'TRAP');
  createTrapLink = true;
  assert.equal((await sp.build([spStep], spActions)).status.make, 'failed', 'action creating symlink parent fails');
  assert.equal(fs.lstatSync(sp.full('dist'), { throwIfNoEntry: false }), undefined);
  assert.equal(fs.readFileSync(path.join(spVictim, 'a.txt'), 'utf8'), 'VICTIM');

  // Output symlink counts 0 bytes toward maxBytes (even when its target is 100 bytes).
  const cap = project({ 'shared/big.txt': 'B'.repeat(100) });
  const smallStep: Step = { name: 'small', action: 'small', outputs: ['small.txt'] };
  const linkStep: Step = { name: 'linkOnly', action: 'linkOnly', outputs: ['big-link'] };
  await cap.build([smallStep], actions, { maxBytes: 10 });
  assert.equal((await cap.build([linkStep], actions, { maxBytes: 10 })).status.linkOnly, 'ran');
  cap.remove('big-link');
  assert.equal((await cap.build([linkStep], actions, { maxBytes: 10 })).status.linkOnly, 'cached', 'output link counted 0 bytes');
  assert.equal(fs.readlinkSync(cap.full('big-link')), 'shared/big.txt');
  assert.equal((await cap.build([smallStep], actions)).status.small, 'cached', 'small entry not evicted by 0-byte link');
});

test('absent deps paths invalidated when created and ignore missing parents', async () => {
  const p = project({ 'src.txt': 'entry', 'defaults/a.txt': 'def1' });
  let customDeps: string | null = null;
  const actions = {
    up: act(({ root }) => fs.mkdirSync(path.join(root, 'gen/up'), { recursive: true })),
    other: act(({ root }) => {
      write(root, 'gen/other.txt', 'other');
      fs.mkdirSync(path.join(root, 'gen/other-dir'), { recursive: true });
    }),
    make: act(({ root }) => {
      if (customDeps !== null) {
        write(root, 'dist/out.txt', 'x');
        write(root, 'gen/make.deps', customDeps);
        return;
      }
      const override = path.join(root, 'overrides/a.txt');
      let st: fs.Stats | null = null;
      try {
        st = fs.lstatSync(override);
      } catch {
        st = null;
      }
      if (st) {
        const text = st.isFile() ? read(root, 'overrides/a.txt') : 'non-file';
        write(root, 'dist/out.txt', `override:${text}`);
        if (st.isFile()) {
          write(root, 'gen/make.deps', 'overrides/a.txt\n');
        } else {
          write(root, 'gen/make.deps', 'defaults/a.txt\n');
        }
      } else {
        write(root, 'dist/out.txt', `default:${read(root, 'defaults/a.txt')}`);
        write(root, 'gen/make.deps', '!overrides/a.txt\n!./overrides/a.txt\n!gen/up/opt.txt\ndefaults/a.txt\n');
      }
    }),
  };
  const steps: Step[] = [
    { name: 'up', action: 'up', outputs: ['gen/up/'] },
    { name: 'other', action: 'other', outputs: ['gen/other.txt', 'gen/other-dir/'] },
    { name: 'make', action: 'make', inputs: ['src.txt'], outputs: ['dist/out.txt'], after: ['up'], deps: 'gen/make.deps' },
  ];

  // Missing parent folder counts as absent.
  assert.equal((await p.build(steps, actions)).status.make, 'ran');
  assert.equal(p.text('dist/out.txt'), 'default:def1');
  assert.equal((await p.build(steps, actions)).status.make, 'cached', 'still absent with missing parent');

  // Empty parent folder counts as absent.
  fs.mkdirSync(p.full('overrides'));
  assert.equal((await p.build(steps, actions)).status.make, 'cached', 'still absent with empty parent folder');

  // Regular-file parent (ENOTDIR) counts as absent.
  p.put('overrides', 'not-a-dir');
  assert.equal((await p.build(steps, actions)).status.make, 'cached', 'still absent when parent is a regular file');

  // Creating the file misses and stores a second variant.
  p.remove('overrides');
  p.put('overrides/a.txt', 'ov1');
  assert.equal((await p.build(steps, actions)).status.make, 'ran', 'override created');
  assert.equal(p.text('dist/out.txt'), 'override:ov1');
  p.put('defaults/a.txt', 'def2');
  assert.equal((await p.build(steps, actions)).status.make, 'cached', 'unused default changed while override exists');

  // Deleting override and reverting default hits variant 1.
  p.remove('overrides');
  p.put('defaults/a.txt', 'def1');
  assert.equal((await p.build(steps, actions)).status.make, 'cached', 'back to absent variant');
  assert.equal(p.text('dist/out.txt'), 'default:def1');

  // Empty folder or broken symlink at the absent path breaks the match.
  const folderSnap = project({ 'src.txt': 'entry', 'defaults/a.txt': 'def1' }, p.cacheDir);
  fs.mkdirSync(folderSnap.full('overrides/a.txt'), { recursive: true });
  assert.equal((await folderSnap.build(steps, actions)).status.make, 'ran', 'folder invalidates !path');

  const brokenCache = newFolder();
  const bp = project({ 'src.txt': 'entry', 'defaults/a.txt': 'def1' }, brokenCache);
  await bp.build(steps, actions);
  fs.mkdirSync(bp.full('overrides'), { recursive: true });
  fs.symlinkSync('nowhere', bp.full('overrides/a.txt'));
  assert.equal((await bp.build(steps, actions)).status.make, 'ran', 'broken symlink invalidates !path');

  // Valid in-root parent symlink along a `!` path counts as absent and invalidates when the file appears.
  const absOutside = newFolder();
  fs.mkdirSync(p.full('gooddir'), { recursive: true });
  fs.symlinkSync('gooddir', p.full('goodlink'));
  p.put('src.txt', 'good-parent-link');
  customDeps = '!goodlink/nope.txt\ndefaults/a.txt\n';
  assert.equal((await p.build(steps, actions)).status.make, 'ran', 'valid parent symlink for !path');
  assert.equal((await p.build(steps, actions)).status.make, 'cached', 'valid parent symlink stays cached');
  p.put('gooddir/nope.txt', 'created');
  customDeps = 'defaults/a.txt\n';
  assert.equal((await p.build(steps, actions)).status.make, 'ran', 'creating file behind parent symlink invalidates !path');
  p.remove('gooddir', 'goodlink');

  // Invalid ! lines (including escaping, forbidden, broken and cyclic parent symlinks) fail the step and remove outputs and deps file.
  const badAbsent: [string, () => void, string][] = [
    ['exists as file', () => { p.remove('overrides'); p.put('overrides/a.txt', 'x'); }, '!overrides/a.txt\n'],
    ['exists as folder', () => { p.remove('overrides'); fs.mkdirSync(p.full('overrides/a.txt'), { recursive: true }); }, '!overrides/a.txt\n'],
    ['exists as broken symlink', () => { p.remove('overrides'); fs.mkdirSync(p.full('overrides'), { recursive: true }); fs.symlinkSync('missing', p.full('overrides/a.txt')); }, '!overrides/a.txt\n'],
    ['contradiction present and absent', () => {}, 'defaults/a.txt\n!defaults/a.txt\n'],
    ['trailing slash', () => {}, '!overrides/\n'],
    ['escapes root', () => {}, '!../outside.txt\n'],
    ['absolute path', () => {}, '!/tmp/nope\n'],
    ['forbidden other output', () => {}, '!gen/other.txt\n'],
    ['own output', () => {}, '!dist/out.txt\n'],
    ['parent symlink escapes root', () => { p.remove('esc'); fs.symlinkSync(absOutside, p.full('esc')); }, '!esc/nope.txt\n'],
    ['parent symlink to forbidden output', () => { p.remove('forb'); fs.symlinkSync('gen/other-dir', p.full('forb')); }, '!forb/nope.txt\n'],
    ['broken parent symlink', () => { p.remove('broken'); fs.symlinkSync('nowhere', p.full('broken')); }, '!broken/nope.txt\n'],
    ['cyclic parent symlink', () => { p.remove('cyc'); fs.symlinkSync('cyc', p.full('cyc')); }, '!cyc/nope.txt\n'],
  ];
  for (const [label, setup, text] of badAbsent) {
    setup();
    p.put('src.txt', `bad-${label}`);
    customDeps = text;
    const res = await p.build(steps, actions);
    assert.equal(res.status.make, 'failed', label);
    assert.equal(p.text('dist/out.txt'), null, `${label}: output removed`);
    assert.equal(fs.existsSync(p.full('gen/make.deps')), false, `${label}: deps removed`);
  }
});

test('aborting signal cancels queued builds immediately and drains running ones', async () => {
  const p = project({ 'src.txt': 'v1', 'd.txt': 'd1' });
  p.put('out/c.txt', 'old-c');
  p.put('gen/c.deps', 'old-c-deps');
  p.put('out/d.txt', 'old-d');
  p.put('out/e.txt', 'old-e');
  p.put('out/preSkip.txt', 'old-preSkip');
  p.put('out/b.txt', 'old-b');

  // Prime step d in cache for out/a.txt = 'v1' (with a different version of `a` so `a` itself still runs in b1).
  await p.build(
    [
      { name: 'a', action: 'a', inputs: ['src.txt'], outputs: ['out/a.txt'] },
      { name: 'd', action: 'd', inputs: ['d.txt'], outputs: ['out/d.txt'], after: ['a'] },
    ],
    {
      a: act(({ root }) => write(root, 'out/a.txt', read(root, 'src.txt')), 99),
      d: act(({ root }) => write(root, 'out/d.txt', 'cached-d')),
    },
  );
  p.remove('out/a.txt');
  p.put('out/d.txt', 'old-d');

  // Already-aborted signal resolves immediately without checking invalid config or touching disk.
  const already = new AbortController();
  already.abort();
  const alreadyRes = await p.build([{ name: 'bad', action: 'missing-action' }], {}, { signal: already.signal });
  assert.equal(alreadyRes.ok, false);
  assert.equal(alreadyRes.aborted, true);
  assert.deepEqual(alreadyRes.steps, [{ name: 'bad', status: 'skipped' }]);

  let aRuns = 0;
  let cRan = false;
  let b2Started = false;
  let b3Started = false;
  let aSawAbort = false;
  let bSawAbort = false;
  const aStarted = signal();
  const bStarted = signal();
  const aRelease = signal();
  const bRelease = signal();
  let b1Settled = false;

  const actions = {
    preFail: act(() => { throw new Error('early'); }),
    a: act(async ({ root, signal: actSignal }) => {
      aRuns += 1;
      actSignal?.addEventListener('abort', () => { aSawAbort = true; });
      aStarted.resolve();
      await soon(aRelease.promise, 'a release');
      aSawAbort ||= Boolean(actSignal?.aborted);
      write(root, 'out/a.txt', read(root, 'src.txt'));
    }),
    b: act(async ({ root, signal: actSignal }) => {
      actSignal?.addEventListener('abort', () => { bSawAbort = true; });
      bStarted.resolve();
      await soon(bRelease.promise, 'b release');
      bSawAbort ||= Boolean(actSignal?.aborted);
      write(root, 'out/b.txt', 'partial-b');
      throw new Error('b failed while draining');
    }),
    c: act(({ root }) => { cRan = true; write(root, 'out/c.txt', 'new-c'); }),
    d: act(({ root }) => write(root, 'out/d.txt', 'cached-d')),
    e: act(({ root }) => write(root, 'out/e.txt', 'new-e')),
    noop: act(() => {}),
  };
  const b1Steps: Step[] = [
    { name: 'preFail', action: 'preFail', outputs: ['out/preFail.txt'] },
    { name: 'preSkip', action: 'noop', after: ['preFail'], outputs: ['out/preSkip.txt'] },
    { name: 'a', action: 'a', inputs: ['src.txt'], outputs: ['out/a.txt'], pool: 'heavy' },
    { name: 'b', action: 'b', outputs: ['out/b.txt'] },
    { name: 'c', action: 'c', outputs: ['out/c.txt'], deps: 'gen/c.deps', pool: 'heavy' },
    { name: 'd', action: 'd', inputs: ['d.txt'], outputs: ['out/d.txt'], after: ['a'] },
    { name: 'e', action: 'e', outputs: ['out/e.txt'], after: ['b'] },
  ];

  const c1 = new AbortController();
  const c2 = new AbortController();
  const b1Promise = p.build([], actions, { config: { pools: { heavy: 1 }, steps: b1Steps }, jobs: 2, signal: c1.signal }).then((r) => {
    b1Settled = true;
    return r;
  });

  await soon(aStarted.promise, 'a started');
  await soon(bStarted.promise, 'b started');
  await waitFor(() => p.text('out/preSkip.txt') === null, 'preSkip removed before abort');
  assert.equal(p.text('out/preSkip.txt'), null, 'preSkip removed before abort');

  // Queue build 2 (invalid config, mutable steps) and build 3 behind build 1.
  const b2Steps: Step[] = [{ name: 'q2', action: 'missing-action' }];
  const b2Promise = p.build(b2Steps, {}, { signal: c2.signal });
  b2Steps.push({ name: 'added-later', action: 'missing-action' });
  const b3Promise = p.build([{ name: 'q3', action: 'q3', outputs: ['out/q3.txt'] }], {
    q3: act(({ root }) => { b3Started = true; write(root, 'out/q3.txt', 'done'); }),
  });

  try {
    // Abort queued build 2 while build 1 is still running: must resolve immediately without waiting for build 1.
    c2.abort();
    await soon(b2Promise, 'queued build 2 abort');
    const b2Res = await b2Promise;
    assert.equal(b2Res.ok, false);
    assert.equal(b2Res.aborted, true);
    assert.deepEqual(b2Res.steps, [{ name: 'q2', status: 'skipped' }], 'used snapshotted steps');
    assert.equal(b2Started, false);
    assert.equal(b1Settled, false);
    assert.equal(b3Started, false);

    // Now abort running build 1; it must wait for a and b before settling and before starting build 3.
    c1.abort();
    await letOthersRun();
    assert.equal(b1Settled, false, 'build 1 waits for running actions');
    assert.equal(b3Started, false, 'build 3 waits for build 1 to drain');
    assert.equal(cRan, false);
  } finally {
    aRelease.resolve();
    bRelease.resolve();
  }
  const b1Res = await b1Promise;
  assert.equal(b1Res.ok, false);
  assert.equal(b1Res.aborted, true);
  assert.equal(aSawAbort, true, 'action a saw signal aborted');
  assert.equal(bSawAbort, true, 'action b saw signal aborted');
  assert.deepEqual(b1Res.status, {
    preFail: 'failed',
    preSkip: 'skipped',
    a: 'ran',
    b: 'failed',
    c: 'skipped',
    d: 'skipped',
    e: 'skipped',
  });
  assert.equal(cRan, false);
  assert.equal(p.text('out/a.txt'), 'v1', 'succeeded in-flight a kept output');
  assert.equal(p.text('out/b.txt'), null, 'failed in-flight b removed output');
  assert.equal(p.text('out/c.txt'), 'old-c', 'unstarted c output left alone');
  assert.equal(p.text('gen/c.deps'), 'old-c-deps', 'unstarted c deps left alone');
  assert.equal(p.text('out/d.txt'), 'old-d', 'cached d not restored after abort');
  assert.equal(p.text('out/e.txt'), 'old-e', 'unstarted e output left alone after b failed during drain');

  const b3Res = await b3Promise;
  assert.equal(b3Res.ok, true);
  assert.ok(!b3Res.aborted);
  assert.equal(b3Started, true);
  assert.equal(p.text('out/q3.txt'), 'done');

  // Verify a's output was stored in the cache while draining.
  const aAgain = await p.build([{ name: 'a', action: 'a', inputs: ['src.txt'], outputs: ['out/a.txt'] }], actions);
  assert.equal(aAgain.status.a, 'cached');
  assert.equal(aRuns, 1);
});

test('build snapshots options at call time and queues symlinked roots together', async () => {
  const p = project();
  const symRoot = path.join(base, `queue-sym-${++folders}`);
  fs.symlinkSync(p.root, symRoot);
  p.put('b.txt', 'old-b');

  let b1Running = false;
  let overlapped = false;
  let heavyActive = 0;
  let maxHeavy = 0;
  const b1Started = signal();
  const b1Release = signal();
  const actions = {
    hold: act(async ({ root }) => {
      b1Running = true;
      b1Started.resolve();
      await soon(b1Release.promise, 'b1 release');
      write(root, 'hold.txt', 'ok');
      b1Running = false;
    }),
    emit: act(async ({ root, settings, env }) => {
      overlapped ||= b1Running;
      if (settings.heavy) {
        heavyActive += 1;
        maxHeavy = Math.max(maxHeavy, heavyActive);
        await letOthersRun();
      }
      try {
        write(root, settings.out, `${settings.heading}|${settings.tags.join(',')}|${env.E}`);
      } finally {
        if (settings.heavy) heavyActive -= 1;
      }
    }),
  };

  const b1 = build({ root: p.root, cacheDir: p.cacheDir, config: { steps: [{ name: 'hold', action: 'hold', outputs: ['hold.txt'] }] }, actions });
  await soon(b1Started.promise, 'b1 started');

  const cfg: Config = {
    pools: { heavy: 1 },
    steps: [
      { name: 'a', action: 'emit', outputs: ['a.txt'], env: ['E'], pool: 'heavy', settings: { out: 'a.txt', heading: 'V2', tags: ['x'], heavy: true } },
      { name: 'a2', action: 'emit', outputs: ['a2.txt'], env: ['E'], pool: 'heavy', settings: { out: 'a2.txt', heading: 'V2', tags: ['y'], heavy: true } },
      { name: 'b', action: 'emit', outputs: ['b.txt'], env: ['E'], settings: { out: 'b.txt', heading: 'B', tags: [] } },
    ],
  };
  const env: Record<string, string> = { E: 'e2' };
  const only = ['a', 'a2'];
  const b2 = build({ root: symRoot, cacheDir: p.cacheDir, config: cfg, actions, env, only, jobs: 2 });

  // Mutate all caller objects synchronously while b2 is queued behind b1.
  cfg.steps[0].settings!.heading = 'V3';
  (cfg.steps[0].settings!.tags as string[]).push('mut');
  cfg.steps.push({ name: 'c', action: 'emit', outputs: ['c.txt'], settings: { out: 'c.txt', heading: 'C', tags: [] } });
  cfg.pools!.heavy = 99;
  env.E = 'e3';
  only.push('b');

  // Queue b3 with an invalid config and fix it before b1 ends: b3 must still be refused.
  const badCfg: Config = { steps: [{ name: 'x', action: 'missing' }] };
  const b3 = build({ root: symRoot, cacheDir: p.cacheDir, config: badCfg, actions });
  badCfg.steps[0].action = 'emit';

  // Queue b4 with valid pools mutated to 0 while queued (must still pass), and b5 with 0 mutated to 1 (must fail).
  const cfg4: Config = { pools: { heavy: 1 }, steps: [{ name: 'p4', action: 'emit', outputs: ['p4.txt'], pool: 'heavy', settings: { out: 'p4.txt', heading: '4', tags: [] } }] };
  const b4 = build({ root: symRoot, cacheDir: p.cacheDir, config: cfg4, actions });
  cfg4.pools!.heavy = 0;

  const cfg5: Config = { pools: { heavy: 0 }, steps: [{ name: 'p5', action: 'emit', outputs: ['p5.txt'], pool: 'heavy', settings: { out: 'p5.txt', heading: '5', tags: [] } }] };
  const b5 = build({ root: symRoot, cacheDir: p.cacheDir, config: cfg5, actions });
  cfg5.pools!.heavy = 1;

  try {
    await letOthersRun();
    assert.equal(p.text('a.txt'), null, 'b2 waits for b1 across symlinked root');
  } finally {
    b1Release.resolve();
  }

  await b1;
  const b2Res = await b2;
  assert.equal(overlapped, false, 'builds through symlinked root never overlap');
  assert.equal(maxHeavy, 1, 'b2 used snapshotted pool limit of 1');
  assert.deepEqual(b2Res.steps.map((s) => [s.name, s.status]), [['a', 'ran'], ['a2', 'ran'], ['b', 'skipped']]);
  assert.equal(p.text('a.txt'), 'V2|x|e2', 'b2 used call-time snapshot');
  assert.equal(p.text('b.txt'), 'old-b', 'b stayed unselected');
  await assert.rejects(b3, ConfigError, 'b3 validated call-time snapshot');
  assert.equal((await b4).ok, true, 'b4 kept snapshotted valid pool limit');
  await assert.rejects(b5, ConfigError, 'b5 kept snapshotted invalid pool limit');
});

test('waiting steps re-check inputs and cache when a slot opens', async () => {
  const cacheDir = newFolder();
  const p1 = project({ 'h2.txt': 'v1', 'extra.txt': 'e1' }, cacheDir);
  const p2 = project({ 'h2.txt': 'v1', 'extra.txt': 'e1' }, cacheDir);

  const h1Started = signal();
  const h1Release = signal();
  let h2RunsOnP1 = 0;
  const order: string[] = [];
  const actions = (isP1: boolean) => ({
    h1: act(async () => {
      h1Started.resolve();
      await soon(h1Release.promise, 'h1 release');
    }),
    h2: act(({ root }) => {
      if (isP1) h2RunsOnP1 += 1;
      order.push('h2');
      write(root, 'h2.out', `${read(root, 'h2.txt')}|${read(root, 'extra.txt')}`);
      write(root, 'gen/h2.deps', 'extra.txt\n');
    }),
    h3: act(({ root }) => { order.push('h3'); write(root, 'h3.out', read(root, 'h2.out')); }),
    h4: act(({ root }) => { order.push('h4'); write(root, 'h4.out', 'four'); }),
  });
  const h2Step: Step = { name: 'h2', action: 'h2', inputs: ['h2.txt'], outputs: ['h2.out'], deps: 'gen/h2.deps', pool: 'heavy' };
  const steps: Step[] = [
    { name: 'h1', action: 'h1', pool: 'heavy' },
    h2Step,
    { name: 'h3', action: 'h3', after: ['h2'], outputs: ['h3.out'], pool: 'heavy' },
    { name: 'h4', action: 'h4', outputs: ['h4.out'], pool: 'heavy' },
  ];

  // Case 1: another folder populates the cache for h2 while h2 waits for the heavy pool.
  const run1 = p1.build([], actions(true), { config: { pools: { heavy: 1 }, steps }, jobs: 1 });
  await soon(h1Started.promise, 'h1 started');
  await letOthersRun();
  await p2.build([], actions(false), { config: { pools: { heavy: 1 }, steps: [h2Step] } });
  h1Release.resolve();
  const res1 = await run1;
  assert.deepEqual(res1.status, { h1: 'ran', h2: 'cached', h3: 'ran', h4: 'ran' });
  assert.equal(h2RunsOnP1, 0, 'h2 did not run after p2 populated cache while waiting');
  assert.equal(p1.text('h2.out'), 'v1|e1');
  assert.deepEqual(order.slice(1), ['h3', 'h4'], 'h3 unblocked ahead of h4 when h2 hit cache on re-check');

  // Case 2: input disappears while waiting -> fails without running action and releases slot for h4.
  const q = project({ 'h2.txt': 'v-miss', 'extra.txt': 'e1', 'h2.out': 'stale' });
  const qStart = signal();
  const qRel = signal();
  let qH2Ran = false;
  const qActions = {
    h1: act(async () => { qStart.resolve(); await soon(qRel.promise, 'q release'); }),
    h2: act(() => { qH2Ran = true; }),
    h3: act(() => {}),
    h4: act(({ root }) => write(root, 'h4.out', 'ok')),
  };
  const qRun = q.build([], qActions, { config: { pools: { heavy: 1 }, steps }, jobs: 1 });
  await soon(qStart.promise, 'q start');
  await letOthersRun();
  q.remove('h2.txt');
  qRel.resolve();
  const qRes = await qRun;
  assert.deepEqual(qRes.status, { h1: 'ran', h2: 'failed', h3: 'skipped', h4: 'ran' });
  assert.equal(qH2Ran, false);
  assert.equal(q.text('h2.out'), null);

  // Case 3: input changes to another uncached value while waiting -> stores under new key, does not poison old key.
  const r = project({ 'h2.txt': 'old-v', 'extra.txt': 'e1' });
  const rStart = signal();
  const rRel = signal();
  const rActions = {
    h1: act(async () => { rStart.resolve(); await soon(rRel.promise, 'r release'); }),
    h2: act(({ root }) => {
      write(root, 'h2.out', read(root, 'h2.txt'));
      write(root, 'gen/h2.deps', 'extra.txt\n');
    }),
  };
  const rSteps: Step[] = [{ name: 'h1', action: 'h1', pool: 'heavy' }, h2Step];
  const rRun = r.build([], rActions, { config: { pools: { heavy: 1 }, steps: rSteps }, jobs: 1 });
  await soon(rStart.promise, 'r start');
  await letOthersRun();
  r.put('h2.txt', 'new-v');
  rRel.resolve();
  assert.equal((await rRun).status.h2, 'ran');
  assert.equal(r.text('h2.out'), 'new-v');
  assert.equal((await r.build([], rActions, { config: { pools: { heavy: 1 }, steps: [h2Step] } })).status.h2, 'cached', 'stored under new key');
  r.put('h2.txt', 'old-v');
  assert.equal((await r.build([], rActions, { config: { pools: { heavy: 1 }, steps: [h2Step] } })).status.h2, 'ran', 'old key was not poisoned');
  assert.equal(r.text('h2.out'), 'old-v');
});
