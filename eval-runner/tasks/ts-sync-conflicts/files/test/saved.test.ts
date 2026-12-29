import assert from 'node:assert/strict';
import test from 'node:test';
import { createSync } from '../src/index.ts';

const clock = () => 3_600_000;

test('notes survive a restart', () => {
  const before = createSync({ clock });
  const set = { title: 'Trip', pinned: true };
  before.push({
    device: 'phone',
    sentAt: clock(),
    changes: [{ seq: 1, noteId: 'n1', kind: 'edit', madeAt: 3_000_000, set, addTags: ['travel'] }],
  });
  const after = createSync({ clock, saved: JSON.parse(JSON.stringify(before.save())) });
  assert.deepEqual(after.pull(0), before.pull(0));
  assert.equal(after.pull(0).notes.length, 1);
});
