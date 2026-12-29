import assert from 'node:assert/strict';
import test from 'node:test';
import { runImport } from '../src/index.ts';
import type { ImportRecord, LegacyPlugin } from '../src/index.ts';

function runImportAsync(plugins: LegacyPlugin[], records: ImportRecord[]): Promise<ImportRecord[]> {
  return new Promise((resolve, reject) => {
    runImport(plugins, records, (err, out) => {
      if (err) reject(err);
      else resolve(out ?? []);
    });
  });
}

test('runs callback plugins in order and skips null results', async () => {
  const addTag: LegacyPlugin = {
    name: 'add-tag',
    process(record, _ctx, done) {
      done(null, { ...record, tag: 'ok' });
    },
  };
  const dropDrafts: LegacyPlugin = {
    name: 'drop-drafts',
    process(record, _ctx, done) {
      done(null, record.draft ? null : record);
    },
  };
  const upperTitle: LegacyPlugin = {
    name: 'upper-title',
    process(record, _ctx, done) {
      done(null, { ...record, title: String(record.title).toUpperCase() });
    },
  };

  const out = await runImportAsync(
    [addTag, dropDrafts, upperTitle],
    [
      { title: 'mug' },
      { title: 'draft-plate', draft: true },
      { title: 'bowl' },
    ],
  );

  assert.deepEqual(out, [
    { title: 'MUG', tag: 'ok' },
    { title: 'BOWL', tag: 'ok' },
  ]);
});

test('calls setup before process and teardown after', async () => {
  const events: string[] = [];
  const make = (name: string): LegacyPlugin => ({
    name,
    setup(_ctx, done) {
      events.push(`setup:${name}`);
      done(null);
    },
    process(record, _ctx, done) {
      events.push(`process:${name}:${String(record.id)}`);
      done(null, record);
    },
    teardown(_ctx, done) {
      events.push(`teardown:${name}`);
      done(null);
    },
  });

  await runImportAsync([make('first'), make('second')], [{ id: 1 }]);

  assert.deepEqual(events, [
    'setup:first',
    'setup:second',
    'process:first:1',
    'process:second:1',
    'teardown:second',
    'teardown:first',
  ]);
});
