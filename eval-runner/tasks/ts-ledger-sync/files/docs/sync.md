# Entry sync

`syncEntries({ client, store, sleep })` runs once an hour and copies what changed in the ledger.

1. It starts from `store.getCheckpoint()`, the `updatedAt` of the last entry we have dealt with. When
   there is none, it reads everything.
2. It asks for the largest pages the SDK allows.
3. What happens to an entry depends on its status:
   - `posted`: saved to the store.
   - `void`: removed from the store. An entry we never had needs no removal.
   - `pending`: ignored. It comes again with a new `updatedAt` when it is posted.
4. An entry is only written when its revision is newer than the one in the store. The ledger sends some
   entries again, for example the one at the checkpoint.
5. Amounts are stored in the smallest unit of their currency, as a whole number. Not every currency has
   two decimals.
6. After every page, first the entries are written and then the checkpoint is moved to the last entry of
   that page, whatever its status. If the store fails, the checkpoint must not have moved past entries
   that were not written. A page can be empty and still have more pages after it.
7. The SDK does not retry. A call that fails with a retryable error is tried again, up to 4 tries in
   total for that call. Wait as long as the error asks for, or 200, 400 and 800 ms when it does not say.
   This also counts for opening the session. Other errors are passed on at once.
8. Page tokens can expire during a long run. Then start again from the checkpoint. If a token expires
   again before a new page has arrived, pass the error on.
9. The ledger allows only a few open sessions. The session is always closed, also after an error. If
   closing fails after an error, the first error is the one to pass on.

It returns `{ saved, removed, pages }`: entries saved, entries removed, and pages received.
