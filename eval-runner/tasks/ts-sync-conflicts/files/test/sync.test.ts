import assert from 'node:assert/strict';
import test from 'node:test';
import { createSync } from '../src/index.ts';
import type { Change } from '../src/index.ts';

const MINUTE = 60_000;
const clock = () => 60 * MINUTE;

const edit = (seq: number, minute: number, what: Partial<Change>): Change => ({
  seq, noteId: 'n1', kind: 'edit', madeAt: minute * MINUTE, ...what,
});

test('an edit reaches the other devices', () => {
  const sync = createSync({ clock });
  const changes = [edit(1, 50, { set: { title: 'Shopping' }, addTags: ['home'] })];
  assert.deepEqual(sync.push({ device: 'phone', sentAt: clock(), changes }), { accepted: [1] });
  assert.deepEqual(sync.pull(0), {
    notes: [{ id: 'n1', revision: 1, deleted: false, title: 'Shopping', body: '', pinned: false, tags: ['home'] }],
    revision: 1,
  });
  assert.deepEqual(sync.pull(1), { notes: [], revision: 1 });
});

test('the later edit wins', () => {
  const sync = createSync({ clock });
  sync.push({ device: 'laptop', sentAt: clock(), changes: [edit(1, 55, { set: { title: 'Groceries' } })] });
  sync.push({ device: 'phone', sentAt: clock(), changes: [edit(1, 50, { set: { title: 'Shopping' } })] });
  const [note] = sync.pull(0).notes;
  assert.equal(note.deleted === false && note.title, 'Groceries');
});

test('a note can be deleted', () => {
  const sync = createSync({ clock });
  const remove: Change = { seq: 2, noteId: 'n1', kind: 'delete', madeAt: 55 * MINUTE };
  sync.push({ device: 'phone', sentAt: clock(), changes: [edit(1, 50, { set: { title: 'Shopping' } })] });
  sync.push({ device: 'phone', sentAt: clock(), changes: [remove] });
  assert.equal(sync.pull(0).notes[0].deleted, true);
});
