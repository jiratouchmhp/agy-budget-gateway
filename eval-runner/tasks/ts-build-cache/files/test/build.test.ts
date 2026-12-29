import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { actions, build, checkConfig } from '../src/index.ts';
import type { Action } from '../src/index.ts';

const newFolder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'handbook-'));

/** A copy of the handbook, so that the tests do not write into this repository. */
function handbook() {
  const root = newFolder();
  for (const name of ['build.json', 'content', 'templates', 'theme']) {
    fs.cpSync(path.join(import.meta.dirname, '..', name), path.join(root, name), { recursive: true });
  }
  return { root, actions, config: JSON.parse(fs.readFileSync(path.join(root, 'build.json'), 'utf8')) };
}

test('builds the handbook', async () => {
  const project = handbook();
  const result = await build(project);
  assert.equal(result.ok, true);
  assert.match(fs.readFileSync(path.join(project.root, 'dist/pages/tools.html'), 'utf8'), /<h1>Tools<\/h1>/);
  assert.ok(fs.existsSync(path.join(project.root, 'dist/styles.css')));
});

test('a second build takes everything from the cache', async () => {
  const project = handbook();
  await build(project);
  const { steps } = await build(project);
  assert.deepEqual(steps.map((step) => step.status), ['cached', 'cached', 'cached', 'cached']);
});

test('a changed file runs its step again', async () => {
  const root = newFolder();
  const upper: Action = {
    version: 1,
    run: () => fs.writeFileSync(path.join(root, 'b.txt'), fs.readFileSync(path.join(root, 'a.txt'), 'utf8').toUpperCase()),
  };
  const project = { root, actions: { upper }, config: { steps: [{ name: 'up', action: 'upper', inputs: ['a.txt'], outputs: ['b.txt'] }] } };
  fs.writeFileSync(path.join(root, 'a.txt'), 'one');
  await build(project);
  fs.writeFileSync(path.join(root, 'a.txt'), 'three');
  assert.deepEqual((await build(project)).steps, [{ name: 'up', status: 'ran' }]);
  assert.equal(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'THREE');
});

test('a step that does not exist is reported', () => {
  const config = { steps: [{ name: 'pages', action: 'pages', after: ['mneu'] }] };
  assert.deepEqual(checkConfig(config, actions), [{ step: 'pages', code: 'unknown-step' }]);
});
