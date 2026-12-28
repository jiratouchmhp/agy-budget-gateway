import type { createClient } from '../sdk/ledgerkit/index.ts';
import type { EntryStore } from './store.ts';

export interface SyncOptions {
  client: ReturnType<typeof createClient>;
  store: EntryStore;
  sleep: (ms: number) => Promise<void>;
}

export interface SyncResult {
  saved: number;
  removed: number;
  pages: number;
}

export async function syncEntries(_options: SyncOptions): Promise<SyncResult> {
  throw new Error('Not written yet');
}
