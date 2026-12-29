import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApprovals, reminders, Store } from '../src/index.ts';

test('people are reminded after three days', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'approvals-'));
  const store = new Store(path.join(folder, 'data.json'));
  const people = (id: string) => ({ id, manager: id === 'rosa' ? 'lena' : null, limit: 1000 });
  const approvals = createApprovals({ store, people, clock: () => new Date('2026-03-10T09:00:00Z') });
  const first = approvals.submit('rosa', 50, 'Lamp').id;
  const second = approvals.submit('rosa', 70, 'Fan').id;
  assert.deepEqual(reminders(store, new Date('2026-03-13T08:59:00Z')), []);
  assert.deepEqual(reminders(store, new Date('2026-03-13T09:00:00Z')), [{ to: 'lena', requests: [first, second] }]);
});
