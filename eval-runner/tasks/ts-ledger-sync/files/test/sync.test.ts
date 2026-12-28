import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '../sdk/ledgerkit/index.ts';
import { MemoryStore } from '../src/store.ts';
import { syncEntries } from '../src/sync.ts';

test('copies one page', async () => {
  const client = createClient({
    apiKey: 'k',
    transport: async (path) => {
      if (path === '/sessions/open') return { status: 200, body: { session: 's1' } };
      if (path === '/sessions/close') return { status: 204 };
      return {
        status: 200,
        body: {
          entries: [
            { id: 'a', revision: 1, status: 'posted', amount: '12.30', currency: 'EUR', updatedAt: '2026-01-01T00:00:00Z' },
          ],
          nextPageToken: null,
        },
      };
    },
  });
  const store = new MemoryStore();
  assert.deepEqual(await syncEntries({ client, store, sleep: async () => {} }), { saved: 1, removed: 0, pages: 1 });
  assert.deepEqual(store.entries.get('a'), { id: 'a', revision: 1, amountMinor: 1230, currency: 'EUR' });
});
