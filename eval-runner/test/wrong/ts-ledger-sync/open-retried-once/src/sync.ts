import {
  LedgerError,
  MAX_PAGE_SIZE,
  PageExpiredError,
  RateLimitedError,
  toMinorUnits,
  type createClient,
  type Entry,
  type ListOptions,
  type Session,
} from '../sdk/ledgerkit/index.ts';
import type { EntryStore } from './store.ts';

const TRIES = 4;
const FIRST_WAIT_MS = 200;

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

export async function syncEntries({ client, store, sleep }: SyncOptions): Promise<SyncResult> {
  async function retry<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await call();
      } catch (error) {
        if (!(error instanceof LedgerError) || !error.retryable || attempt === TRIES) throw error;
        const asked = error instanceof RateLimitedError ? error.retryAfterMs : undefined;
        await sleep(asked ?? FIRST_WAIT_MS * 2 ** (attempt - 1));
      }
    }
  }

  let session: Session;
  try {
    session = await client.openSession();
  } catch (error) {
    if (!(error instanceof LedgerError) || !error.retryable) throw error;
    await sleep(FIRST_WAIT_MS);
    session = await client.openSession();
  }
  let result: SyncResult;
  try {
    result = await copyPages(session, store, retry);
  } catch (error) {
    await session.close().catch(() => {});
    throw error;
  }
  await session.close();
  return result;
}

async function copyPages(
  session: Session,
  store: EntryStore,
  retry: <T>(call: () => Promise<T>) => Promise<T>,
): Promise<SyncResult> {
  const result: SyncResult = { saved: 0, removed: 0, pages: 0 };
  const fromCheckpoint = async (): Promise<ListOptions> => {
    const since = await store.getCheckpoint();
    return since === null ? {} : { since };
  };

  let where = await fromCheckpoint();
  let restartedAt: string | null | undefined;
  for (;;) {
    let page;
    try {
      page = await retry(() => session.listEntries({ ...where, pageSize: MAX_PAGE_SIZE }));
    } catch (error) {
      if (!(error instanceof PageExpiredError) || restartedAt !== undefined) throw error;
      restartedAt = await store.getCheckpoint();
      where = restartedAt === null ? {} : { since: restartedAt };
      continue;
    }
    result.pages += 1;
    const applied = result.saved + result.removed;
    for (const entry of page.entries) await apply(entry, store, result);
    const last = page.entries.at(-1);
    if (last) await store.setCheckpoint(last.updatedAt);
    if (
      restartedAt !== undefined &&
      (result.saved + result.removed > applied || (last !== undefined && last.updatedAt !== restartedAt))
    ) {
      restartedAt = undefined;
    }
    if (page.nextPageToken === null) return result;
    where = { pageToken: page.nextPageToken };
  }
}

async function apply(entry: Entry, store: EntryStore, result: SyncResult): Promise<void> {
  if (entry.status === 'pending') return;
  const known = await store.getRevision(entry.id);
  if (known !== null && known >= entry.revision) return;
  if (entry.status === 'void') {
    if (known === null) return;
    await store.remove(entry.id);
    result.removed += 1;
    return;
  }
  await store.save({
    id: entry.id,
    revision: entry.revision,
    amountMinor: toMinorUnits(entry.amount, entry.currency),
    currency: entry.currency,
  });
  result.saved += 1;
}
