import { LedgerError, MAX_PAGE_SIZE, PageExpiredError, RateLimitedError, toMinorUnits } from '../sdk/ledgerkit/index.ts';
import type { createClient, Entry, ListOptions, Page, Session } from '../sdk/ledgerkit/index.ts';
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

type Sleep = SyncOptions['sleep'];

/**
 * Makes one SDK call, up to four times. `ownPauses` are for errors that do not say how long to wait. When an
 * error does say it, none of them is used up.
 */
async function call<T>(request: () => Promise<T>, sleep: Sleep, tries = 4, ownPauses = [200, 400, 800]): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (tries === 1 || !(error instanceof LedgerError && error.retryable)) throw error;
    const asked = error instanceof RateLimitedError ? error.retryAfterMs : undefined;
    const pause = asked ?? ownPauses.shift()!;
    if (pause > 0) await sleep(pause);
    return call(request, sleep, tries - 1, ownPauses);
  }
}

/**
 * Every page since the checkpoint. The reader has to deal with a page, and move the checkpoint, before it
 * asks for the next one: when a page token has expired, listing goes on from there.
 */
async function* readPages(session: Session, store: EntryStore, sleep: Sleep): AsyncGenerator<Page> {
  const fromCheckpoint = async (): Promise<ListOptions> => ({ since: (await store.getCheckpoint()) ?? undefined });
  let from = await fromCheckpoint();
  let startedAgain = false;
  while (true) {
    let page: Page;
    try {
      page = await call(() => session.listEntries({ ...from, pageSize: MAX_PAGE_SIZE }), sleep);
    } catch (error) {
      if (startedAgain || !(error instanceof PageExpiredError)) throw error;
      startedAgain = true;
      from = await fromCheckpoint();
      continue;
    }
    startedAgain = false;
    yield page;
    if (page.nextPageToken === null) return;
    from = { pageToken: page.nextPageToken };
  }
}

/** Brings one entry into the store. Says what it did, or nothing when the store was up to date. */
async function applyEntry(entry: Entry, store: EntryStore): Promise<'saved' | 'removed' | undefined> {
  if (entry.status === 'pending') return undefined;
  const ours = await store.getRevision(entry.id);
  if (ours !== null && ours >= entry.revision) return undefined;
  if (entry.status === 'posted') {
    const { id, revision, currency } = entry;
    await store.save({ id, revision, amountMinor: toMinorUnits(entry.amount, currency), currency });
    return 'saved';
  }
  if (ours === null) return undefined;
  await store.remove(entry.id);
  return 'removed';
}

export async function syncEntries({ client, store, sleep }: SyncOptions): Promise<SyncResult> {
  const result: SyncResult = { saved: 0, removed: 0, pages: 0 };
  const session = await call(() => client.openSession(), sleep);
  try {
    for await (const { entries } of readPages(session, store, sleep)) {
      result.pages += 1;
      for (const entry of entries) {
        const done = await applyEntry(entry, store);
        if (done) result[done] += 1;
      }
      const last = entries.at(-1);
      if (last) await store.setCheckpoint(last.updatedAt);
    }
  } catch (error) {
    await session.close().catch(() => undefined);
    throw error;
  }
  // Not repeated on an error: the SDK treats a session as closed from the first try on.
  await session.close();
  return result;
}
